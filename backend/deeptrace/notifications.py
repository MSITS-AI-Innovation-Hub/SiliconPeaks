"""Workflow email notifications (@mentions in case comments, analyses finished after the user left).

Each email is sent as plain text plus a short branded HTML version (``compose``). The logo is the site's
``/deeptrace-icon.png`` (the app icon as a PNG, since email clients block SVG), so it shows only when ``DEEPTRACE_APP_URL`` (or a frontend origin) is set.

Notices are queued on the database session and sent only after that session commits, so a rolled-back
action never sends mail. Delivery problems are logged and never fail the request.

Messages carry a case link and nothing else from the case: no filename, finding, score or comment text.
Recipients read the case in DeepTrace, behind sign-in.

Backends (``DEEPTRACE_EMAIL_BACKEND``): ``disabled`` (default), ``log`` (writes to the API log; for
development), ``ses`` (Amazon SES v2). Addresses come from the Cognito user pool in Cognito mode, from
``DEEPTRACE_EMAIL_ADDRESSES`` otherwise, or from the username itself when it is an email address.
"""

from __future__ import annotations

import logging
import re
import time
from collections.abc import Iterable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from html import escape

from sqlalchemy import event
from sqlalchemy.orm import Session

from deeptrace.config import settings

logger = logging.getLogger("deeptrace.notifications")

OUTBOX = "deeptrace_outbox"
EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_ADDRESS_TTL_SECONDS = 3600
_addresses: dict[str, tuple[float, str | None]] = {}
_executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="deeptrace-email")


@dataclass(frozen=True)
class Email:
    subject: str
    text: str
    html: str


@dataclass(frozen=True)
class Notice:
    email: Email
    usernames: tuple[str, ...] = ()
    # Cognito groups whose members also receive the notice (expanded at delivery, Cognito mode only).
    groups: tuple[str, ...] = ()
    exclude: str | None = None


def enabled() -> bool:
    return settings.email_backend != "disabled"


def queue(session: Session, email: Email, usernames: Iterable[str | None] = (),
          groups: Iterable[str] = (), exclude: str | None = None) -> None:
    """Send ``email`` to these users once ``session`` commits."""
    if not enabled():
        return
    names = tuple(sorted({name for name in usernames if name and name != exclude}))
    group_names = tuple(sorted(set(groups)))
    if names or group_names:
        session.info.setdefault(OUTBOX, []).append(Notice(email, names, group_names, exclude))


def send_now(email: Email, usernames: Iterable[str]) -> None:
    """Send outside a database transaction (background work finishing). Delivery runs off the caller's thread."""
    if not enabled():
        return
    names = tuple(sorted({name for name in usernames if name}))
    if not names:
        return
    notice = Notice(email, names)
    if settings.email_backend == "ses":
        _executor.submit(deliver, notice)
    else:
        deliver(notice)


def _base_url() -> str:
    return (settings.app_url or (settings.frontend_origins[0] if settings.frontend_origins else "")).rstrip("/")


def app_link(path: str = "/") -> str:
    base = _base_url()
    return f"{base}{path}" if base else ""


def case_link(analysis_id: str) -> str:
    return app_link(f"/analyses/{analysis_id}/")


# Every email shares this footer. Case details stay behind sign-in.
_FOOTER = "Results are advisory and need review by a qualified person. Sign in to DeepTrace to see the details."
_BLUE = "#3d4fd6"
_INK = "#0e1218"
_MUTED = "#5b6068"


def compose(subject: str, heading: str, paragraph: str, button: str, link: str) -> Email:
    """A short branded email: logo, heading, one paragraph, one button, and the advisory footer.

    ``link`` may be empty when no site URL is configured; the email then simply has no button.
    """
    text = f"{heading}\n\n{paragraph}\n\n" + (f"{button}: {link}\n\n" if link else "") + f"{_FOOTER}\n\n— DeepTrace\n"
    base = _base_url()
    logo = (f'<img src="{escape(base)}/deeptrace-icon.png" width="28" height="28" alt="" '
            'style="display:block;border:0;border-radius:6px">') if base else ""
    action = (f'<tr><td style="padding:8px 0 28px">'
              f'<a href="{escape(link)}" style="display:inline-block;background:{_BLUE};color:#ffffff;'
              f'text-decoration:none;font-weight:600;font-size:15px;padding:12px 22px;border-radius:8px">'
              f'{escape(button)}</a></td></tr>') if link else ""
    html = f"""<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>{escape(subject)}</title></head>
<body style="margin:0;padding:0;background:#f3f4f7">
<div style="display:none;max-height:0;overflow:hidden">{escape(paragraph)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f7">
<tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:12px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:{_INK}">
<tr><td style="padding:28px 32px 0">
<table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td style="padding-right:{10 if logo else 0}px">{logo}</td>
<td style="font-size:17px;font-weight:700;letter-spacing:-0.01em">DeepTrace</td>
</tr></table></td></tr>
<tr><td style="padding:0 32px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
<tr><td style="padding:28px 0 8px;font-size:22px;line-height:1.3;font-weight:700">{escape(heading)}</td></tr>
<tr><td style="padding:0 0 24px;font-size:15px;line-height:1.6">{escape(paragraph)}</td></tr>
{action}
<tr><td style="border-top:1px solid #e3e5ea;padding:16px 0 28px;font-size:12px;line-height:1.5;color:{_MUTED}">{escape(_FOOTER)}</td></tr>
</table></td></tr>
</table>
</td></tr></table>
</body></html>
"""
    return Email(subject, text, html)


def analysis_ready(analysis_id: str | None) -> Email:
    if analysis_id:
        return compose("Your DeepTrace results are ready", "Your results are ready",
                       "We finished screening the file you uploaded. Your results are waiting for you.",
                       "View results", case_link(analysis_id))
    return compose("Your DeepTrace results are ready", "Your results are ready",
                   "We finished screening the file you uploaded. You'll find it in your reports.",
                   "Open reports", app_link("/reports/"))


def analysis_failed() -> Email:
    return compose("We couldn't finish your DeepTrace analysis", "We couldn't finish your analysis",
                   "Something went wrong while screening your file. Sorry about that. "
                   "Please upload it again and we'll take another look.",
                   "Upload again", app_link("/detector/"))


def mentioned(author: str, analysis_id: str) -> Email:
    return compose(f"{author} mentioned you in DeepTrace", f"{author} mentioned you",
                   f"{author} mentioned you in a comment on a case and may need your input.",
                   "Open the case", case_link(analysis_id))


@event.listens_for(Session, "after_commit")
def _send_after_commit(session: Session) -> None:
    for notice in session.info.pop(OUTBOX, []):
        if settings.email_backend == "ses":
            _executor.submit(deliver, notice)
        else:
            deliver(notice)


@event.listens_for(Session, "after_rollback")
def _discard_after_rollback(session: Session) -> None:
    session.info.pop(OUTBOX, None)


def deliver(notice: Notice) -> None:
    usernames = set(notice.usernames)
    for group in notice.groups:
        try:
            usernames.update(_cognito_group_members(group))
        except Exception as exc:  # botocore errors are not importable without boto3
            logger.warning("Could not list Cognito group %s for notification: %s", group, type(exc).__name__)
    usernames.discard(notice.exclude or "")
    usernames -= _opted_out(usernames)
    sent: set[str] = set()
    for username in sorted(usernames):
        try:
            address = email_for(username)
            if not address:
                logger.info("No email address for user %s; notification skipped", username)
                continue
            if address.lower() in sent:
                continue
            send_email(address, notice.email)
            sent.add(address.lower())
        except Exception as exc:
            logger.warning("Notification to user %s failed: %s", username, type(exc).__name__)


def _opted_out(usernames: set[str]) -> set[str]:
    """Users who turned email off in their account preferences. Fails open: a lookup error still sends."""
    if not usernames:
        return set()
    try:
        from deeptrace.db.session import session_scope
        from deeptrace.workflow.account import wants_email
        with session_scope() as session:
            return {name for name in usernames if not wants_email(session, name)}
    except Exception as exc:
        logger.warning("Could not read email preferences: %s", type(exc).__name__)
        return set()


def send_email(address: str, email: Email) -> None:
    if settings.email_backend == "log":
        logger.info("Email (log backend) to %s: %s\n%s", address, email.subject, email.text)
        return
    if settings.email_backend != "ses":
        return
    _ses_client().send_email(
        FromEmailAddress=settings.email_from,
        Destination={"ToAddresses": [address]},
        Content={"Simple": {"Subject": {"Data": email.subject, "Charset": "UTF-8"},
                            "Body": {"Text": {"Data": email.text, "Charset": "UTF-8"},
                                     "Html": {"Data": email.html, "Charset": "UTF-8"}}}},
    )


def email_for(username: str) -> str | None:
    """Email address for a DeepTrace username, or None when none is known."""
    configured = settings.email_addresses.get(username)
    if configured:
        return configured
    if EMAIL.match(username):
        return username
    if settings.auth_mode != "cognito" or not settings.cognito_user_pool_id:
        return None
    cached = _addresses.get(username)
    if cached and time.monotonic() - cached[0] < _ADDRESS_TTL_SECONDS:
        return cached[1]
    address = _cognito_email(username)
    _addresses[username] = (time.monotonic(), address)
    return address


def _cognito_email(username: str) -> str | None:
    client = _cognito_client()
    try:
        user = client.admin_get_user(UserPoolId=settings.cognito_user_pool_id, Username=username)
    except client.exceptions.UserNotFoundException:
        return None
    attributes = {item["Name"]: item["Value"] for item in user.get("UserAttributes", [])}
    if not user.get("Enabled", True) or attributes.get("email_verified") != "true":
        return None
    return attributes.get("email")


def _cognito_group_members(group: str) -> set[str]:
    if settings.auth_mode != "cognito" or not settings.cognito_user_pool_id:
        return set()
    paginator = _cognito_client().get_paginator("list_users_in_group")
    members: set[str] = set()
    for page in paginator.paginate(UserPoolId=settings.cognito_user_pool_id, GroupName=group):
        for user in page.get("Users", []):
            if user.get("Enabled", True):
                members.add(user["Username"])
    return members


def _ses_client():
    import boto3
    region = settings.ses_region or settings.aws_region
    return boto3.client("sesv2", region_name=region) if region else boto3.client("sesv2")


def _cognito_client():
    import boto3
    return boto3.client("cognito-idp", region_name=settings.aws_region)
