"""Cognito user-pool administration for the admin console (Cognito mode only).

These calls use the API server's AWS credentials (the EC2 instance role), never the caller's token, so the
instance role needs these ``cognito-idp`` actions on the pool:

    ListUsers, ListUsersInGroup, AdminGetUser, AdminCreateUser, AdminAddUserToGroup,
    AdminRemoveUserFromGroup, AdminEnableUser, AdminDisableUser, AdminUserGlobalSignOut

A missing permission surfaces as :class:`CognitoAdminError` with a message naming the action, so the
console can explain what to grant instead of failing silently.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from deeptrace.config import settings

ROLE_GROUPS = ("administrator", "investigator")


class CognitoAdminError(Exception):
    def __init__(self, status_code: int, detail: str):
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


def available() -> bool:
    return settings.auth_enabled and settings.auth_mode == "cognito" and bool(settings.cognito_user_pool_id)


def _client():
    import boto3
    return boto3.client("cognito-idp", region_name=settings.aws_region)


def _call(action: str, **kwargs: Any) -> dict:
    client = _client()
    try:
        return getattr(client, _snake(action))(UserPoolId=settings.cognito_user_pool_id, **kwargs)
    except Exception as exc:  # botocore is optional at import time; inspect the error shape instead
        code = getattr(exc, "response", {}).get("Error", {}).get("Code", type(exc).__name__)
        message = getattr(exc, "response", {}).get("Error", {}).get("Message", str(exc))
        if code in ("AccessDeniedException", "AccessDenied", "UnauthorizedOperation"):
            raise CognitoAdminError(503, f"The server's AWS role is not allowed to call cognito-idp:{action}.") from exc
        if code == "UserNotFoundException":
            raise CognitoAdminError(404, "That user does not exist in the user pool.") from exc
        if code == "UsernameExistsException":
            raise CognitoAdminError(409, "A user with that username or email already exists.") from exc
        if code in ("InvalidParameterException", "InvalidPasswordException"):
            raise CognitoAdminError(422, message or "Cognito rejected the request.") from exc
        if code in ("NoCredentialsError", "NoRegionError", "PartialCredentialsError"):
            raise CognitoAdminError(503, "The server has no AWS credentials for Cognito.") from exc
        raise CognitoAdminError(502, f"Cognito {action} failed: {message or code}") from exc


def _snake(action: str) -> str:
    return "".join(f"_{char.lower()}" if char.isupper() else char for char in action).lstrip("_")


def _iso(value: Any) -> str | None:
    return value.isoformat() if isinstance(value, datetime) else (str(value) if value else None)


def _user(raw: dict) -> dict:
    attributes = {item["Name"]: item["Value"] for item in raw.get("Attributes", raw.get("UserAttributes", []))}
    return {
        "username": raw["Username"],
        "sub": attributes.get("sub"),
        "email": attributes.get("email"),
        "email_verified": attributes.get("email_verified") == "true",
        "name": attributes.get("name"),
        "enabled": bool(raw.get("Enabled", True)),
        "status": raw.get("UserStatus"),
        "created_at": _iso(raw.get("UserCreateDate")),
    }


def list_people() -> list[dict]:
    """Every user in the pool with their DeepTrace role (highest group wins; no group means investigator)."""
    users: dict[str, dict] = {}
    token = None
    while True:
        page = _call("ListUsers", **({"PaginationToken": token} if token else {}), Limit=60)
        for raw in page.get("Users", []):
            users[raw["Username"]] = _user(raw)
        token = page.get("PaginationToken")
        if not token:
            break
    groups: dict[str, set[str]] = {name: set() for name in users}
    for group in ROLE_GROUPS:
        token = None
        while True:
            page = _call("ListUsersInGroup", GroupName=group, Limit=60, **({"NextToken": token} if token else {}))
            for raw in page.get("Users", []):
                groups.setdefault(raw["Username"], set()).add(group)
            token = page.get("NextToken")
            if not token:
                break
    for name, person in users.items():
        member = groups.get(name, set())
        person["role"] = "administrator" if "administrator" in member else "investigator"
    return list(users.values())


def set_role(username: str, role: str) -> None:
    other = "investigator" if role == "administrator" else "administrator"
    _call("AdminAddUserToGroup", Username=username, GroupName=role)
    _call("AdminRemoveUserFromGroup", Username=username, GroupName=other)


def set_enabled(username: str, enabled: bool) -> None:
    _call("AdminEnableUser" if enabled else "AdminDisableUser", Username=username)


def sign_out(username: str) -> None:
    _call("AdminUserGlobalSignOut", Username=username)


def invite(username: str, email: str, role: str, name: str | None) -> dict:
    """Creates the user and lets Cognito email a temporary password; they choose their own at first sign-in."""
    attributes = [{"Name": "email", "Value": email}, {"Name": "email_verified", "Value": "true"}]
    if name:
        attributes.append({"Name": "name", "Value": name})
    created = _call("AdminCreateUser", Username=username, UserAttributes=attributes, DesiredDeliveryMediums=["EMAIL"])
    _call("AdminAddUserToGroup", Username=username, GroupName=role)
    person = _user(created["User"])
    person["role"] = role
    return person
