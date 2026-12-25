import httpx
import pytest
import respx
from langchain_openai import ChatOpenAI, OpenAIEmbeddings

from app.models.adapters.trustedrouter import TrustedRouterAdapter
from app.models.clients.embedding_client import EmbeddingClient, EmbeddingConfig
from app.models.clients.model_factory import ModelConfig, create_chat_model
from app.models.clients.rerank_client import RerankClient, RerankConfig
from app.models.registry import AdapterRegistry
from app.models.services.model_provider_service import (
    _get_model_discovery_provider_type,
)

_BASE_URL = "https://api.trustedrouter.com/v1"
_APP_ATTRIBUTION_HEADERS = {
    "HTTP-Referer": "https://github.com/syrizelink/OpenFic",
    "X-Title": "OpenFic",
}


def _model(model_id: str, name: str, modality: str, output: str) -> dict[str, object]:
    return {
        "id": model_id,
        "name": name,
        "architecture": {"modality": modality, "output_modalities": [output]},
    }


_MODELS = [
    _model(
        "anthropic/claude-sonnet-5.5",
        "Anthropic: Claude Sonnet 5.5",
        "text+image->text",
        "text",
    ),
    _model("deepseek/deepseek-v4-flash", "", "text->text", "text"),
    _model(
        "google/gemini-3-pro-image",
        "Gemini 3 Pro Image",
        "image+text->image+text",
        "image",
    ),
    _model("mistralai/mistral-embed", "Mistral Embed", "text->embedding", "embeddings"),
    # 部分 Embedding 模型的 output_modalities 仍为 text，只能依据 modality 区分。
    _model("baai/bge-m3", "BGE M3", "text->embedding", "text"),
    _model("cohere/rerank-5-fast", "Rerank 5 Fast", "text->scores", "scores"),
    _model("openai/gpt-image-2.6-flare", "GPT Image", "text->image", "image"),
]


def _mock_models() -> respx.Route:
    return respx.get(f"{_BASE_URL}/models").mock(
        return_value=httpx.Response(200, json={"data": _MODELS})
    )


def test_trustedrouter_uses_dedicated_adapter_for_model_discovery() -> None:
    runtime_provider_type = _get_model_discovery_provider_type("trustedrouter")

    assert isinstance(
        AdapterRegistry.get_adapter(runtime_provider_type), TrustedRouterAdapter
    )
    assert AdapterRegistry.get_supported_task_types("trustedrouter") == [
        "llm",
        "embedding",
        "rerank",
    ]


def test_trustedrouter_uses_openai_compatible_clients() -> None:
    model = create_chat_model(
        ModelConfig(
            provider_type="trustedrouter",
            base_url=_BASE_URL,
            api_key="tr-test",
            model_id="deepseek/deepseek-v4-flash",
        )
    )
    embeddings = EmbeddingClient(
        EmbeddingConfig(
            provider_type="trustedrouter",
            base_url=_BASE_URL,
            api_key="tr-test",
            model_id="mistralai/mistral-embed",
        )
    )._get_embeddings()

    assert isinstance(model, ChatOpenAI)
    assert model.openai_api_base == _BASE_URL
    assert model.default_headers is not None
    for name, value in _APP_ATTRIBUTION_HEADERS.items():
        assert model.default_headers[name] == value
    assert isinstance(embeddings, OpenAIEmbeddings)
    assert embeddings.default_headers == _APP_ATTRIBUTION_HEADERS
    assert embeddings.openai_api_base == _BASE_URL


@pytest.mark.asyncio
@respx.mock
async def test_trustedrouter_model_discovery_lists_chat_models() -> None:
    models_route = _mock_models()

    async with httpx.AsyncClient() as client:
        models = await TrustedRouterAdapter().get_llm_models(
            client, _BASE_URL, "tr-test"
        )

    assert models == [
        {"id": "anthropic/claude-sonnet-5.5", "name": "Anthropic: Claude Sonnet 5.5"},
        {"id": "deepseek/deepseek-v4-flash", "name": "deepseek/deepseek-v4-flash"},
        {"id": "google/gemini-3-pro-image", "name": "Gemini 3 Pro Image"},
    ]
    request = models_route.calls[0].request
    assert request.headers["Authorization"] == "Bearer tr-test"
    for name, value in _APP_ATTRIBUTION_HEADERS.items():
        assert request.headers[name] == value


@pytest.mark.asyncio
@respx.mock
async def test_trustedrouter_model_discovery_raises_on_http_error() -> None:
    respx.get(f"{_BASE_URL}/models").mock(return_value=httpx.Response(503))

    async with httpx.AsyncClient() as client:
        with pytest.raises(httpx.HTTPStatusError):
            await TrustedRouterAdapter().get_llm_models(client, _BASE_URL, "tr-test")


@pytest.mark.asyncio
@respx.mock
async def test_trustedrouter_discovery_filters_embedding_and_rerank_models() -> None:
    _mock_models()

    async with httpx.AsyncClient() as client:
        adapter = TrustedRouterAdapter()
        embedding_models = await adapter.get_embedding_models(
            client, _BASE_URL, "tr-test"
        )
        rerank_models = await adapter.get_rerank_models(client, _BASE_URL, "tr-test")

    assert embedding_models == [
        {"id": "mistralai/mistral-embed", "name": "Mistral Embed"},
        {"id": "baai/bge-m3", "name": "BGE M3"},
    ]
    assert rerank_models == [{"id": "cohere/rerank-5-fast", "name": "Rerank 5 Fast"}]


@pytest.mark.asyncio
@respx.mock
async def test_trustedrouter_rerank_adds_app_attribution() -> None:
    rerank_route = respx.post(f"{_BASE_URL}/rerank").mock(
        return_value=httpx.Response(
            200, json={"results": [{"index": 0, "relevance_score": 0.9}]}
        )
    )

    result = await RerankClient(
        RerankConfig(
            provider_type="trustedrouter",
            base_url=_BASE_URL,
            api_key="tr-test",
            model_id="cohere/rerank-5-fast",
        )
    ).rerank("query", ["document"])

    assert [item.index for item in result.results] == [0]
    for name, value in _APP_ATTRIBUTION_HEADERS.items():
        assert rerank_route.calls[0].request.headers[name] == value
