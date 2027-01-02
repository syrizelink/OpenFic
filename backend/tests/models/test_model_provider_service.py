# -*- coding: utf-8 -*-
"""
ModelProviderService Tests.
"""

import json

import pytest

from app.core.encryption import EncryptionService
from app.models.catalog import CatalogMatch
from app.models.entities.model_provider import ModelProvider
from app.models.registry import AdapterRegistry
from app.models.services.model_provider_service import ModelProviderService


@pytest.mark.asyncio
async def test_oauth_registrations_are_isolated_by_provider_type_and_issuer(session):
    from sqlmodel import SQLModel

    assert "model_provider_oauth_registrations" in SQLModel.metadata.tables
    from app.models.repos import model_provider_oauth_registration_repo as registration_repo

    scopes = [("openai-codex", "https://auth.openai.com"), ("other-provider", "https://auth.openai.com"), ("openai-codex", "https://other.example.com")]
    for index, (provider_type, issuer) in enumerate(scopes):
        await registration_repo.save_verified(session, provider_type=provider_type, issuer=issuer,
            client_id="same-client-id", subject=f"subject-{index}", email="same@example.com", provider_id=None)
    for index, (provider_type, issuer) in enumerate(scopes):
        registrations = await registration_repo.get_all(session, provider_type=provider_type, issuer=issuer)
        assert len(registrations) == 1
        assert registrations[0].subject == f"subject-{index}"
        assert not {"access_token", "refresh_token", "id_token"} & registrations[0].model_dump().keys()
    with pytest.raises(ValueError, match="identity"):
        await registration_repo.save_verified(session, provider_type=scopes[0][0], issuer=scopes[0][1],
            client_id="same-client-id", subject="wrong-subject", email="same@example.com", provider_id=None)


_ANTHROPIC_COMPATIBLE_PROVIDER_TYPES = [
    "freemodel",
    "minimax",
    "minimax-cn",
    "minimax-coding-plan",
    "minimax-cn-coding-plan",
    "subconscious",
    "thinkingmachines",
]


@pytest.mark.asyncio
async def test_oauth_codex_provider_uses_openai_icon():
    service = ModelProviderService(EncryptionService("id-hEPdEELwlgep9FQhcYQtX7ow188l7WHwy65qOZGQ="))
    provider = ModelProvider(
        name="OpenAI Codex", provider_type="openai-codex", url="https://api.openai.com/v1",
        api_key_encrypted="",
    )
    assert await service.get_effective_icon_path(provider) == "/icons/model/catalog/openai.svg"


class _FakeAdapter:
    @property
    def provider_type(self) -> str:
        return "openai"

    async def get_llm_models(self, client, base_url: str, api_key: str) -> list[dict[str, str]]:
        return [{"id": "llm-1", "name": "LLM 1"}]

    async def get_embedding_models(
        self, client, base_url: str, api_key: str
    ) -> list[dict[str, str]]:
        return [{"id": "embedding-1", "name": "Embedding 1"}]

    async def get_rerank_models(
        self, client, base_url: str, api_key: str
    ) -> list[dict[str, str]]:
        return [{"id": "rerank-1", "name": "Rerank 1"}]

    def supports_llm(self) -> bool:
        return True

    def supports_embedding(self) -> bool:
        return True

    def supports_rerank(self) -> bool:
        return True


@pytest.mark.asyncio
async def test_get_available_models_routes_rerank_to_rerank_models(monkeypatch):
    encryption_service = EncryptionService("id-hEPdEELwlgep9FQhcYQtX7ow188l7WHwy65qOZGQ=")
    service = ModelProviderService(encryption_service)
    provider = ModelProvider(
        name="Test OpenAI",
        url="https://api.openai.com/v1",
        api_key_encrypted=encryption_service.encrypt("test-key"),
        provider_type="openai",
    )

    monkeypatch.setattr(AdapterRegistry, "get_adapter", classmethod(lambda cls, provider_type: _FakeAdapter()))

    models = await service.get_available_models(provider, "rerank")

    assert models == [{"id": "rerank-1", "name": "Rerank 1"}]


@pytest.mark.asyncio
async def test_get_available_models_uses_openai_compatible_adapter_for_catalog_provider(
    monkeypatch,
):
    encryption_service = EncryptionService("id-hEPdEELwlgep9FQhcYQtX7ow188l7WHwy65qOZGQ=")
    service = ModelProviderService(encryption_service)
    provider = ModelProvider(
        name="Upstage",
        url="https://api.upstage.ai/v1/solar",
        api_key_encrypted=encryption_service.encrypt("test-key"),
        provider_type="upstage",
    )
    requested_provider_types: list[str] = []

    def get_adapter(cls, provider_type: str):
        requested_provider_types.append(provider_type)
        return _FakeAdapter()

    def is_supported(cls, provider_type: str, task_type: str) -> bool:
        requested_provider_types.append(provider_type)
        return True

    monkeypatch.setattr(AdapterRegistry, "get_adapter", classmethod(get_adapter))
    monkeypatch.setattr(AdapterRegistry, "is_supported", classmethod(is_supported))

    models = await service.get_available_models(provider, "llm")

    assert models == [{"id": "llm-1", "name": "LLM 1"}]
    assert requested_provider_types == ["openai-compatible", "openai-compatible"]


@pytest.mark.asyncio
@pytest.mark.parametrize("provider_type", _ANTHROPIC_COMPATIBLE_PROVIDER_TYPES)
async def test_get_available_models_uses_anthropic_compatible_adapter_for_anthropic_catalog_provider(
    provider_type: str,
    monkeypatch,
):
    encryption_service = EncryptionService("id-hEPdEELwlgep9FQhcYQtX7ow188l7WHwy65qOZGQ=")
    service = ModelProviderService(encryption_service)
    provider = ModelProvider(
        name=provider_type,
        url="https://gateway.example/v1",
        api_key_encrypted=encryption_service.encrypt("test-key"),
        provider_type=provider_type,
    )
    requested_provider_types: list[str] = []

    def get_adapter(cls, requested_provider_type: str):
        requested_provider_types.append(requested_provider_type)
        return _FakeAdapter()

    def is_supported(cls, requested_provider_type: str, task_type: str) -> bool:
        requested_provider_types.append(requested_provider_type)
        return task_type == "llm"

    monkeypatch.setattr(AdapterRegistry, "get_adapter", classmethod(get_adapter))
    monkeypatch.setattr(AdapterRegistry, "is_supported", classmethod(is_supported))

    models = await service.get_available_models(provider, "llm")

    assert models == [{"id": "llm-1", "name": "LLM 1"}]
    assert requested_provider_types == ["anthropic-compatible", "anthropic-compatible"]


@pytest.mark.asyncio
async def test_get_available_models_passes_custom_headers_to_custom_provider(
    monkeypatch,
):
    encryption_service = EncryptionService("id-hEPdEELwlgep9FQhcYQtX7ow188l7WHwy65qOZGQ=")
    service = ModelProviderService(encryption_service)
    captured_headers: dict[str, str] = {}

    class _HeaderRecordingAdapter(_FakeAdapter):
        async def get_llm_models(
            self, client, base_url: str, api_key: str, *, headers=None
        ) -> list[dict[str, str]]:
            captured_headers.update(headers or {})
            return [{"id": "llm-1", "name": "LLM 1"}]

    provider = ModelProvider(
        name="Custom Provider",
        url="https://gateway.example/v1",
        api_key_encrypted=encryption_service.encrypt("test-key"),
        custom_headers_encrypted=encryption_service.encrypt(
            json.dumps({"X-Provider-Token": "custom-token"})
        ),
        provider_type="openai-compatible",
    )

    monkeypatch.setattr(
        AdapterRegistry,
        "get_adapter",
        classmethod(lambda cls, provider_type: _HeaderRecordingAdapter()),
    )
    monkeypatch.setattr(
        AdapterRegistry,
        "is_supported",
        classmethod(lambda cls, provider_type, task_type: True),
    )

    models = await service.get_available_models(provider, "llm")

    assert models == [{"id": "llm-1", "name": "LLM 1"}]
    assert captured_headers == {"X-Provider-Token": "custom-token"}


@pytest.mark.asyncio
async def test_validate_anthropic_compatible_connection_uses_its_adapter(monkeypatch):
    encryption_service = EncryptionService("id-hEPdEELwlgep9FQhcYQtX7ow188l7WHwy65qOZGQ=")
    service = ModelProviderService(encryption_service)
    requested_provider_types: list[str] = []

    def get_adapter(cls, provider_type: str):
        requested_provider_types.append(provider_type)
        return _FakeAdapter()

    monkeypatch.setattr(AdapterRegistry, "get_adapter", classmethod(get_adapter))

    models = await service.validate_and_get_models(
        "anthropic-compatible",
        "https://gateway.example/v1",
        "test-key",
    )

    assert models == [{"id": "llm-1", "name": "LLM 1"}]
    assert requested_provider_types == ["anthropic-compatible"]


@pytest.mark.asyncio
async def test_validate_openai_responses_compatible_connection_uses_its_adapter(
    monkeypatch,
):
    encryption_service = EncryptionService("id-hEPdEELwlgep9FQhcYQtX7ow188l7WHwy65qOZGQ=")
    service = ModelProviderService(encryption_service)
    requested_provider_types: list[str] = []

    def get_adapter(cls, provider_type: str):
        requested_provider_types.append(provider_type)
        return _FakeAdapter()

    monkeypatch.setattr(AdapterRegistry, "get_adapter", classmethod(get_adapter))

    models = await service.validate_and_get_models(
        "openai-compatible-responses",
        "https://gateway.example",
        "test-key",
    )

    assert models == [{"id": "llm-1", "name": "LLM 1"}]
    assert requested_provider_types == ["openai-compatible-responses"]


@pytest.mark.asyncio
async def test_validate_gemini_compatible_connection_uses_its_adapter(monkeypatch):
    encryption_service = EncryptionService("id-hEPdEELwlgep9FQhcYQtX7ow188l7WHwy65qOZGQ=")
    service = ModelProviderService(encryption_service)
    requested_provider_types: list[str] = []

    def get_adapter(cls, provider_type: str):
        requested_provider_types.append(provider_type)
        return _FakeAdapter()

    monkeypatch.setattr(AdapterRegistry, "get_adapter", classmethod(get_adapter))

    models = await service.validate_and_get_models(
        "gemini-compatible",
        "https://gateway.example",
        "test-key",
    )

    assert models == [{"id": "llm-1", "name": "LLM 1"}]
    assert requested_provider_types == ["gemini-compatible"]


@pytest.mark.asyncio
async def test_get_available_models_uses_gemini_compatible_adapter(monkeypatch):
    encryption_service = EncryptionService("id-hEPdEELwlgep9FQhcYQtX7ow188l7WHwy65qOZGQ=")
    service = ModelProviderService(encryption_service)
    provider = ModelProvider(
        name="Gemini Compatible",
        url="https://gateway.example",
        api_key_encrypted=encryption_service.encrypt("test-key"),
        provider_type="gemini-compatible",
    )
    requested_provider_types: list[str] = []

    def get_adapter(cls, provider_type: str):
        requested_provider_types.append(provider_type)
        return _FakeAdapter()

    def is_supported(cls, provider_type: str, task_type: str) -> bool:
        requested_provider_types.append(provider_type)
        return task_type == "llm"

    monkeypatch.setattr(AdapterRegistry, "get_adapter", classmethod(get_adapter))
    monkeypatch.setattr(AdapterRegistry, "is_supported", classmethod(is_supported))

    models = await service.get_available_models(provider, "llm")

    assert models == [{"id": "llm-1", "name": "LLM 1"}]
    assert requested_provider_types == ["gemini-compatible", "gemini-compatible"]


@pytest.mark.asyncio
async def test_gemini_compatible_supported_task_types_are_llm_only(monkeypatch):
    encryption_service = EncryptionService("id-hEPdEELwlgep9FQhcYQtX7ow188l7WHwy65qOZGQ=")

    class _CatalogService:
        def get_supported_task_types(self, provider_type, catalog_match=None):
            return ["embedding", "llm", "rerank"]

    service = ModelProviderService(encryption_service, catalog_service=_CatalogService())
    provider = ModelProvider(
        name="Gemini Compatible",
        url="https://gateway.example",
        api_key_encrypted=encryption_service.encrypt("test-key"),
        provider_type="gemini-compatible",
    )

    supported_task_types = await service.get_supported_task_types(
        provider,
        catalog_match=CatalogMatch(
            catalog_provider_type="google-genai",
            display_name="Google Generative AI",
            matched_via="api",
        ),
    )

    assert supported_task_types == ["llm"]


@pytest.mark.asyncio
async def test_validate_native_anthropic_connection_keeps_openai_compatible_discovery(
    monkeypatch,
):
    encryption_service = EncryptionService("id-hEPdEELwlgep9FQhcYQtX7ow188l7WHwy65qOZGQ=")
    service = ModelProviderService(encryption_service)
    requested_provider_types: list[str] = []

    def get_adapter(cls, provider_type: str):
        requested_provider_types.append(provider_type)
        return _FakeAdapter()

    monkeypatch.setattr(AdapterRegistry, "get_adapter", classmethod(get_adapter))

    await service.validate_and_get_models(
        "anthropic",
        "https://api.anthropic.com",
        "test-key",
    )

    assert requested_provider_types == ["anthropic", "openai-compatible"]


@pytest.mark.asyncio
async def test_get_available_models_uses_anthropic_compatible_adapter(monkeypatch):
    encryption_service = EncryptionService("id-hEPdEELwlgep9FQhcYQtX7ow188l7WHwy65qOZGQ=")
    service = ModelProviderService(encryption_service)
    provider = ModelProvider(
        name="Anthropic Compatible",
        url="https://gateway.example/v1",
        api_key_encrypted=encryption_service.encrypt("test-key"),
        provider_type="anthropic-compatible",
    )
    requested_provider_types: list[str] = []

    def get_adapter(cls, provider_type: str):
        requested_provider_types.append(provider_type)
        return _FakeAdapter()

    def is_supported(cls, provider_type: str, task_type: str) -> bool:
        requested_provider_types.append(provider_type)
        return task_type == "llm"

    monkeypatch.setattr(AdapterRegistry, "get_adapter", classmethod(get_adapter))
    monkeypatch.setattr(AdapterRegistry, "is_supported", classmethod(is_supported))

    models = await service.get_available_models(provider, "llm")

    assert models == [{"id": "llm-1", "name": "LLM 1"}]
    assert requested_provider_types == ["anthropic-compatible", "anthropic-compatible"]


@pytest.mark.asyncio
async def test_get_available_models_uses_openai_responses_compatible_adapter(monkeypatch):
    encryption_service = EncryptionService("id-hEPdEELwlgep9FQhcYQtX7ow188l7WHwy65qOZGQ=")
    service = ModelProviderService(encryption_service)
    provider = ModelProvider(
        name="OpenAI Responses Compatible",
        url="https://gateway.example",
        api_key_encrypted=encryption_service.encrypt("test-key"),
        provider_type="openai-compatible-responses",
    )
    requested_provider_types: list[str] = []

    def get_adapter(cls, provider_type: str):
        requested_provider_types.append(provider_type)
        return _FakeAdapter()

    def is_supported(cls, provider_type: str, task_type: str) -> bool:
        requested_provider_types.append(provider_type)
        return task_type == "llm"

    monkeypatch.setattr(AdapterRegistry, "get_adapter", classmethod(get_adapter))
    monkeypatch.setattr(AdapterRegistry, "is_supported", classmethod(is_supported))

    models = await service.get_available_models(provider, "llm")

    assert models == [{"id": "llm-1", "name": "LLM 1"}]
    assert requested_provider_types == [
        "openai-compatible-responses",
        "openai-compatible-responses",
    ]


@pytest.mark.asyncio
async def test_create_provider_uses_catalog_api_for_directory_provider(monkeypatch):
    encryption_service = EncryptionService("id-hEPdEELwlgep9FQhcYQtX7ow188l7WHwy65qOZGQ=")
    service = ModelProviderService(encryption_service)

    class _CatalogService:
        async def get_provider(self, provider_type: str):
            assert provider_type == "upstage"
            return type(
                "CatalogProvider",
                (),
                {
                    "api": "https://api.upstage.ai",
                    "default_url": "https://api.upstage.ai",
                },
            )()

    captured: dict[str, str] = {}

    async def create(
        *, session, name, url, api_key_encrypted, provider_type, custom_headers_encrypted
    ):
        captured["url"] = url
        return ModelProvider(
            name=name,
            url=url,
            api_key_encrypted=api_key_encrypted,
            provider_type=provider_type,
        )

    class _Session:
        async def commit(self) -> None:
            return None

    service.catalog_service = _CatalogService()
    monkeypatch.setattr("app.models.services.model_provider_service.model_provider_repo.create", create)

    await service.create_provider(
        session=_Session(),
        name="Upstage",
        url="https://override.example/v1",
        api_key="test-key",
        provider_type="upstage",
    )

    assert captured["url"] == "https://api.upstage.ai"


@pytest.mark.asyncio
async def test_create_provider_uses_supplied_url_when_directory_provider_lacks_api(
    monkeypatch,
):
    encryption_service = EncryptionService("id-hEPdEELwlgep9FQhcYQtX7ow188l7WHwy65qOZGQ=")
    service = ModelProviderService(encryption_service)

    class _CatalogService:
        async def get_provider(self, provider_type: str):
            assert provider_type == "no-api-provider"
            return type("CatalogProvider", (), {"api": None, "default_url": None})()

    captured: dict[str, str] = {}

    async def create(
        *, session, name, url, api_key_encrypted, provider_type, custom_headers_encrypted
    ):
        captured["url"] = url
        return ModelProvider(
            name=name,
            url=url,
            api_key_encrypted=api_key_encrypted,
            provider_type=provider_type,
        )

    class _Session:
        async def commit(self) -> None:
            return None

    service.catalog_service = _CatalogService()
    monkeypatch.setattr("app.models.services.model_provider_service.model_provider_repo.create", create)

    await service.create_provider(
        session=_Session(),
        name="No API",
        url="https://override.example/v1",
        api_key="test-key",
        provider_type="no-api-provider",
    )

    assert captured["url"] == "https://override.example/v1"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("raw_url", "expected_url"),
    [
        (
            "https://custom.example/v1/reranks",
            "https://custom.example/v1",
        ),
        (
            "https://custom.example/v1/rerank/",
            "https://custom.example/v1",
        ),
        (
            "https://dashscope.aliyuncs.com/compatible-api/v1/reranks",
            "https://dashscope.aliyuncs.com/compatible-mode/v1",
        ),
        (
            "https://dashscope.aliyuncs.com/compatible-api/v1",
            "https://dashscope.aliyuncs.com/compatible-mode/v1",
        ),
        (
            "https://ws-123.cn-beijing.maas.aliyuncs.com/compatible-api/v1/reranks?foo=bar",
            "https://ws-123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1?foo=bar",
        ),
        (
            "https://dashscope.aliyuncs.com/compatible-mode/v1",
            "https://dashscope.aliyuncs.com/compatible-mode/v1",
        ),
        (
            "https://api.siliconflow.cn/v1",
            "https://api.siliconflow.cn/v1",
        ),
    ],
)
async def test_validate_and_get_models_normalizes_rerank_and_dashscope_urls(
    monkeypatch,
    raw_url: str,
    expected_url: str,
) -> None:
    encryption_service = EncryptionService("id-hEPdEELwlgep9FQhcYQtX7ow188l7WHwy65qOZGQ=")
    service = ModelProviderService(encryption_service)
    seen_urls: list[str] = []

    class _CapturingAdapter:
        async def get_llm_models(self, client, base_url, api_key, *, headers=None):
            seen_urls.append(base_url)
            return [{"id": "model-1", "name": "Model 1"}]

    monkeypatch.setattr(
        AdapterRegistry,
        "get_adapter",
        classmethod(lambda cls, provider_type: _CapturingAdapter()),
    )

    models = await service.validate_and_get_models(
        "openai-compatible",
        raw_url,
        "test-key",
    )

    assert models == [{"id": "model-1", "name": "Model 1"}]
    assert seen_urls == [expected_url]


@pytest.mark.asyncio
async def test_validate_and_get_models_preserves_query_and_fragment_with_real_adapter(
    monkeypatch,
) -> None:
    import httpx
    import respx

    encryption_service = EncryptionService("id-hEPdEELwlgep9FQhcYQtX7ow188l7WHwy65qOZGQ=")
    service = ModelProviderService(encryption_service)
    seen_urls: list[httpx.URL] = []
    raw_get_urls: list[str] = []
    original_get = httpx.AsyncClient.get

    async def _recording_get(self, url, *args, **kwargs):
        raw_get_urls.append(str(url))
        return await original_get(self, url, *args, **kwargs)

    monkeypatch.setattr(httpx.AsyncClient, "get", _recording_get)

    def _handler(request: httpx.Request) -> httpx.Response:
        seen_urls.append(request.url)
        return httpx.Response(200, json={"data": [{"id": "qwen3-rerank", "name": "Qwen3 Rerank"}]})

    with respx.mock(assert_all_called=True) as router:
        router.get(
            "https://ws-123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/models"
        ).mock(side_effect=_handler)

        models = await service.validate_and_get_models(
            "openai-compatible",
            "https://ws-123.cn-beijing.maas.aliyuncs.com/compatible-api/v1/reranks/?foo=bar#frag",
            "test-key",
        )

    assert models == [{"id": "qwen3-rerank", "name": "Qwen3 Rerank"}]
    assert raw_get_urls == [
        "https://ws-123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/models?foo=bar#frag"
    ]
    assert len(seen_urls) == 1
    assert seen_urls[0].path == "/compatible-mode/v1/models"
    assert seen_urls[0].query == b"foo=bar"
