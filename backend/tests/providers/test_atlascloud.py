"""Atlas Cloud discovery and chat requests use its OpenAI-compatible endpoints."""

import json

import pytest
import respx
from httpx import Response
from langchain_core.messages import HumanMessage

from app.core.encryption import EncryptionService
from app.models.catalog.service import ModelProviderCatalogService
from app.models.clients.model_factory import ModelConfig, create_chat_model
from app.models.entities.model_provider import ModelProvider
from app.models.registry import AdapterRegistry
from app.models.services.model_provider_service import ModelProviderService


@pytest.mark.asyncio
async def test_atlascloud_catalog_entry_is_llm_only() -> None:
    provider = await ModelProviderCatalogService().get_provider("atlascloud")
    assert provider.display_name == "Atlas Cloud"
    assert provider.api == provider.default_url == "https://api.atlascloud.ai/v1"
    assert provider.supported_task_types == ["llm"]
    assert AdapterRegistry.get_supported_task_types("atlascloud") == ["llm"]


@pytest.mark.asyncio
@respx.mock
async def test_atlascloud_discovers_account_models() -> None:
    route = respx.get("https://api.atlascloud.ai/v1/models").mock(
        return_value=Response(
            200,
            json={
                "data": [
                    {"id": "deepseek-ai/deepseek-v4-flash", "name": "DeepSeek V4 Flash"},
                    {"id": "moonshotai/kimi-k3"},
                ]
            },
        )
    )
    encryption = EncryptionService("id-hEPdEELwlgep9FQhcYQtX7ow188l7WHwy65qOZGQ=")
    service = ModelProviderService(encryption)
    provider = ModelProvider(
        name="Atlas Cloud",
        provider_type="atlascloud",
        url="https://api.atlascloud.ai/v1",
        api_key_encrypted=encryption.encrypt("test-key"),
    )
    models = await service.get_available_models(provider, "llm")
    assert models == [
        {"id": "deepseek-ai/deepseek-v4-flash", "name": "DeepSeek V4 Flash"},
        {"id": "moonshotai/kimi-k3", "name": "moonshotai/kimi-k3"},
    ]
    assert route.calls[0].request.headers["authorization"] == "Bearer test-key"


@pytest.mark.asyncio
@respx.mock
async def test_atlascloud_chat_request() -> None:
    route = respx.post("https://api.atlascloud.ai/v1/chat/completions").mock(
        return_value=Response(
            200,
            json={
                "id": "chat-test",
                "object": "chat.completion",
                "created": 0,
                "model": "deepseek-ai/deepseek-v4-flash",
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": "Hello"},
                        "finish_reason": "stop",
                    }
                ],
            },
        )
    )
    model = create_chat_model(
        ModelConfig(
            provider_type="atlascloud",
            base_url="https://api.atlascloud.ai/v1",
            api_key="test-key",
            model_id="deepseek-ai/deepseek-v4-flash",
        )
    )
    response = await model.ainvoke([HumanMessage(content="Hi")])
    assert response.content == "Hello"
    request = route.calls[0].request
    assert request.headers["authorization"] == "Bearer test-key"
    assert json.loads(request.content)["model"] == "deepseek-ai/deepseek-v4-flash"
