import pytest
from fastapi.testclient import TestClient
from backend.app import main, store


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(store, "HOME", tmp_path)
    store.sql(
        "create table items(kind text,id text,body text,ts real,primary key(kind,id))"
    )
    main.plans.clear()
    main.tickets.clear()
    with TestClient(main.app, headers={"X-OmniRoute": "1"}) as c:
        yield c
