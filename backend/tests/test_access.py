from .test_service import setup
from backend.app import providers, store


def test_history_and_file_consent(client, monkeypatch):
    id, s = setup(monkeypatch, client)
    a = store.get("agent", id)
    store.put("agent", id, {**a, "files": False, "history": False})
    resp = client.post(
        "/api/plan", json={"text": "read", "document": "private", "filename": "a.txt"}
    )
    assert resp.status_code == 400
    seen = []

    async def mock(a, prompt, *args):
        seen.append(prompt)
        return "private reply"

    monkeypatch.setattr(providers, "request", mock)
    chat = ""
    for text in ["first", "second"]:
        plan = client.post("/api/plan", json=dict(text=text, chat=chat)).json()
        client.post("/api/run", json=dict(id=plan["id"], agents=[id]))
        chat = plan["chat"]
    assert seen == ["first", "second"]


def test_removal_keeps_connection(client, monkeypatch):
    id, s = setup(monkeypatch, client)
    assert client.post("/api/settings", json={**s, "pool": []}).is_success
    assert client.get("/api/state").json()["agents"][0]["id"] == id
    assert client.delete("/api/agents/" + id).is_success
    state = client.get("/api/state").json()
    assert not state["agents"] and not state["settings"]["router"]


def test_sensitive_validation(client):
    key = "private-test-key"
    for url in (
        "http://example.org",
        "https://user:pwd@example.org",
        "https://example.org/?query=1",
    ):
        response = client.post(
            "/api/test",
            json=dict(name="a", provider="custom", model="demo", url=url, key=key),
        )
        assert response.status_code == 422 and key not in response.text
