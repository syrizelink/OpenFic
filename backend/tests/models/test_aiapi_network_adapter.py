import httpx
import pytest
import respx
from httpx import AsyncClient
from langchain_openai import ChatOpenAI

from app.models.adapters.aiapi_network import AIAPINetworkAdapter
from app.models.clients.model_factory import ModelConfig, create_chat_model
from app.models.registry import AdapterRegistry
from app.models.services.model_provider_service import (
    _get_model_discovery_provider_type,
)

_BASE_URL = "https://api.aiapi.network/v1"
_MODELS = [
    {"id": "deepseek-v4.1-flash", "name": "DeepSeek V4.1 Flash", "type": "text"},
    {"id": "glm-5.3-flash", "type": "text"},
    {
        "id": "text-embedding-3-small",
        "name": "Text Embedding 3 Small",
        "type": "embeddings",
    },
    {"id": "image-model", "name": "Image Model", "type": "image"},
]


def test_aiapi_network_uses_dedicated_adapter_for_model_discovery() -> None:
    runtime_provider_type = _get_model_discovery_provider_type("aiapi-network")

    assert isinstance(
        AdapterRegistry.get_adapter(runtime_provider_type), AIAPINetworkAdapter
    )
    assert AdapterRegistry.get_supported_task_types("aiapi-network") == [
        "llm",
        "embedding",
    ]


def test_create_chat_model_uses_openai_client_for_aiapi_network() -> None:
    model = create_chat_model(
        ModelConfig(
            provider_type="aiapi-network",
            base_url=_BASE_URL,
            api_key="aiapi-test",
            model_id="deepseek-v4.1-flash",
        )
    )

    assert isinstance(model, ChatOpenAI)
    assert model.openai_api_base == _BASE_URL


@pytest.mark.asyncio
@respx.mock
async def test_aiapi_network_model_discovery_filters_by_type() -> None:
    route = respx.get(f"{_BASE_URL}/models").mock(
        return_value=httpx.Response(200, json={"data": _MODELS})
    )

    async with httpx.AsyncClient() as client:
        adapter = AIAPINetworkAdapter()
        llm = await adapter.get_llm_models(client, _BASE_URL, "aiapi-test")
        embedding = await adapter.get_embedding_models(client, _BASE_URL, "aiapi-test")

    assert llm == [
        {"id": "deepseek-v4.1-flash", "name": "DeepSeek V4.1 Flash"},
        {"id": "glm-5.3-flash", "name": "glm-5.3-flash"},
    ]
    assert embedding == [
        {"id": "text-embedding-3-small", "name": "Text Embedding 3 Small"}
    ]
    assert route.calls[0].request.headers["Authorization"] == "Bearer aiapi-test"


@pytest.mark.asyncio
@respx.mock
async def test_aiapi_network_model_discovery_raises_on_invalid_key() -> None:
    respx.get(f"{_BASE_URL}/models").mock(return_value=httpx.Response(401))

    async with httpx.AsyncClient() as client:
        with pytest.raises(httpx.HTTPStatusError):
            await AIAPINetworkAdapter().get_llm_models(client, _BASE_URL, "invalid")


@pytest.mark.asyncio
async def test_create_aiapi_network_provider(client: AsyncClient) -> None:
    response = await client.post(
        "/api/v1/model-providers",
        data={
            "name": "AI API (aiapi.network)",
            "url": "https://ignored.example/v1",
            "api_key": "test-key",
            "provider_type": "aiapi-network",
        },
    )
    assert response.status_code == 201
    payload = response.json()
    assert payload["url"] == _BASE_URL
    assert payload["supported_task_types"] == ["embedding", "llm"]
    assert payload["catalog_match"]["display_name"] == "AI API (aiapi.network)"

    icon = await client.get("/icons/model/catalog/aiapi-network.svg")
    assert icon.status_code == 200
    assert icon.headers["content-type"].startswith("image/svg+xml")


@pytest.mark.asyncio
async def test_switching_a_provider_to_aiapi_network_needs_its_own_key(
    client: AsyncClient,
) -> None:
    created = await client.post(
        "/api/v1/model-providers",
        data={
            "name": "OpenAI",
            "url": "https://api.openai.com/v1",
            "api_key": "openai-key",
            "provider_type": "openai",
        },
    )
    path = f"/api/v1/model-providers/{created.json()['id']}"
    switch = {"url": _BASE_URL, "provider_type": "aiapi-network"}

    for missing in ({}, {"api_key": ""}, {"api_key": "   "}):
        rejected = await client.put(path, data={**switch, **missing})
        assert rejected.status_code == 400
    assert (await client.get(path)).json()["provider_type"] == "openai"

    accepted = await client.put(path, data={**switch, "api_key": "aiapi-key"})
    assert accepted.status_code == 200
    renamed = await client.put(path, data={"name": "AI API"})
    assert renamed.status_code == 200
    assert renamed.json()["provider_type"] == "aiapi-network"


@pytest.mark.asyncio
@pytest.mark.parametrize("url", [None, "https://api.openai.com/v1"])
async def test_switching_a_provider_to_aiapi_network_uses_its_address(
    client: AsyncClient, url: str | None
) -> None:
    created = await client.post(
        "/api/v1/model-providers",
        data={
            "name": "OpenAI",
            "url": "https://api.openai.com/v1",
            "api_key": "openai-key",
            "provider_type": "openai",
        },
    )
    path = f"/api/v1/model-providers/{created.json()['id']}"
    switch = {"provider_type": "aiapi-network", "api_key": "aiapi-key"}
    if url is not None:
        switch["url"] = url

    switched = await client.put(path, data=switch)

    assert switched.status_code == 200
    assert switched.json()["url"] == _BASE_URL
