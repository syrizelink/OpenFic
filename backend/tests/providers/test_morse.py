"""Morse discovery and chat requests use the documented OpenAI-compatible endpoints."""

import json

import pytest
import respx
from httpx import Response
from langchain_core.messages import HumanMessage

from app.core.encryption import EncryptionService
from app.models.clients.model_factory import ModelConfig, create_chat_model
from app.models.entities.model_provider import ModelProvider
from app.models.services.model_provider_service import ModelProviderService


@pytest.mark.asyncio
@respx.mock
async def test_morse_discovers_account_models() -> None:
    route = respx.get("https://inference.trymorse.ai/v1/models").mock(
        return_value=Response(
            200,
            json={
                "data": [
                    {"id": "z-ai/glm-5.3-uncensored"},
                    {"id": "deepseek-ai/deepseek-v4.1-flash-uncensored"},
                    {"id": "google/gemma-4-26b-a4b-uncensored"},
                ]
            },
        )
    )
    encryption = EncryptionService("id-hEPdEELwlgep9FQhcYQtX7ow188l7WHwy65qOZGQ=")
    service = ModelProviderService(encryption)
    provider = ModelProvider(
        name="Morse",
        provider_type="morse",
        url="https://inference.trymorse.ai/v1",
        api_key_encrypted=encryption.encrypt("test-key"),
    )
    models = await service.get_available_models(provider, "llm")
    assert [model["id"] for model in models] == [
        "z-ai/glm-5.3-uncensored",
        "deepseek-ai/deepseek-v4.1-flash-uncensored",
        "google/gemma-4-26b-a4b-uncensored",
    ]
    assert route.calls[0].request.headers["authorization"] == "Bearer test-key"


@pytest.mark.asyncio
@respx.mock
async def test_morse_chat_request() -> None:
    route = respx.post("https://inference.trymorse.ai/v1/chat/completions").mock(
        return_value=Response(
            200,
            json={
                "id": "chat-test",
                "object": "chat.completion",
                "created": 0,
                "model": "z-ai/glm-5.3-uncensored",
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
            provider_type="morse",
            base_url="https://inference.trymorse.ai/v1",
            api_key="test-key",
            model_id="z-ai/glm-5.3-uncensored",
        )
    )
    response = await model.ainvoke([HumanMessage(content="Hi")])
    assert response.content == "Hello"
    request = route.calls[0].request
    assert request.headers["authorization"] == "Bearer test-key"
    assert json.loads(request.content)["model"] == "z-ai/glm-5.3-uncensored"
