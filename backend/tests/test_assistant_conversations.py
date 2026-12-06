from tests.test_workflow import analyze, client, isolated, login  # noqa: F401  (isolated is an autouse fixture)


def conversation(case_id: str, **extra) -> dict:
    return {"case_id": case_id, "title": "Vocoder question", "draft": "", "messages": [
        {"id": "m1", "role": "user", "text": "Why was this not flagged?", "status": "done"},
        {"id": "m2", "role": "assistant", "text": "LFCC-LCNN scored 0.16.", "status": "done",
         "citations": [{"finding_id": "f1", "start_time": 2.0}]},
    ], **extra}


def test_conversations_follow_the_user_and_stay_private():
    analyst = login("dps.employee", "analyst-pass")
    admin = login("dps.admin", "admin-pass")
    case_id = analyze(analyst)["analysis_id"]

    saved = client.put("/v1/assistant/conversations/c-1", headers=analyst, json=conversation(case_id, draft="And the face?"))
    assert saved.status_code == 200
    listed = client.get("/v1/assistant/conversations", headers=analyst).json()
    assert [(item["id"], item["case_id"], item["draft"], len(item["messages"])) for item in listed] == [
        ("c-1", case_id, "And the face?", 2)]
    assert listed[0]["messages"][1]["citations"] == [{"finding_id": "f1", "start_time": 2.0}]

    # Updating replaces the conversation; an interrupted answer is stored as stopped.
    body = conversation(case_id)
    body["messages"].append({"id": "m3", "role": "assistant", "text": "partial", "status": "streaming"})
    client.put("/v1/assistant/conversations/c-1", headers=analyst, json=body)
    stored = client.get("/v1/assistant/conversations", headers=analyst).json()[0]
    assert stored["messages"][-1]["status"] == "stopped" and stored["draft"] == ""

    # Private: another user, even an administrator who can open the case, neither sees nor overwrites it.
    assert client.get("/v1/assistant/conversations", headers=admin).json() == []
    assert client.put("/v1/assistant/conversations/c-1", headers=admin, json=conversation(case_id)).status_code == 404
    assert client.delete("/v1/assistant/conversations/c-1", headers=admin).status_code == 404

    assert client.delete("/v1/assistant/conversations/c-1", headers=analyst).status_code == 204
    assert client.get("/v1/assistant/conversations", headers=analyst).json() == []


def test_conversations_need_a_readable_case_and_are_deleted_with_it():
    analyst = login("dps.employee", "analyst-pass")
    case_id = analyze(analyst)["analysis_id"]
    assert client.put("/v1/assistant/conversations/c-2", headers=analyst, json=conversation("missing-case")).status_code == 404
    assert client.put("/v1/assistant/conversations/c-2", headers=analyst, json=conversation(case_id)).status_code == 200
    other_case = analyze(analyst)["analysis_id"]
    moved = client.put("/v1/assistant/conversations/c-2", headers=analyst, json=conversation(other_case))
    assert moved.status_code == 409

    assert client.delete(f"/v1/analyses/{case_id}", headers=analyst).status_code == 204
    assert client.get("/v1/assistant/conversations", headers=analyst).json() == []


def test_conversation_size_limits():
    analyst = login("dps.employee", "analyst-pass")
    case_id = analyze(analyst)["analysis_id"]
    too_long = conversation(case_id, draft="x" * 4001)
    assert client.put("/v1/assistant/conversations/c-3", headers=analyst, json=too_long).status_code == 422
    bad_role = conversation(case_id)
    bad_role["messages"][0]["role"] = "system"
    assert client.put("/v1/assistant/conversations/c-3", headers=analyst, json=bad_role).status_code == 422
