# -*- coding: utf-8 -*-
"""
Tests for RerankClient.
"""

import pytest
import respx
from httpx import Response

from app.core.errors import ProviderAuthError, ValidationError
from app.models.clients.rerank_client import RerankClient, RerankConfig, resolve_rerank_url


def _make_client() -> RerankClient:
    return RerankClient(
        RerankConfig(
            provider_type="openrouter",
            base_url="https://openrouter.ai/api/v1",
            api_key="test-key",
            model_id="test-reranker",
        )
    )


@pytest.mark.asyncio
@respx.mock
async def test_rerank_parses_response_and_sends_top_n() -> None:
    route = respx.post("https://openrouter.ai/api/v1/rerank").mock(
        return_value=Response(
            200,
            json={
                "model": "test-reranker",
                "results": [
                    {"index": 1, "relevance_score": 0.91},
                    {"index": 0, "relevance_score": 0.62},
                ],
                "usage": {"total_tokens": 42},
            },
        )
    )

    client = _make_client()
    response = await client.rerank(
        "hero betrays the guild",
        ["the guild trusted the hero", "the hero betrays the guild"],
        top_n=1,
    )

    assert route.called
    assert route.calls[0].request.headers["authorization"] == "Bearer test-key"
    assert route.calls[0].request.read() == (
        b'{"model":"test-reranker","query":"hero betrays the guild",'
        b'"documents":["the guild trusted the hero","the hero betrays the guild"],'
        b'"top_n":1}'
    )
    assert response.model == "test-reranker"
    assert response.usage == {"total_tokens": 42}
    assert [(item.index, item.relevance_score) for item in response.results] == [
        (1, 0.91),
        (0, 0.62),
    ]


@pytest.mark.asyncio
@respx.mock
async def test_rerank_sends_custom_headers() -> None:
    route = respx.post("https://gateway.example/v1/rerank").mock(
        return_value=Response(
            200,
            json={
                "model": "test-reranker",
                "results": [{"index": 0, "relevance_score": 0.9}],
            },
        )
    )
    client = RerankClient(
        RerankConfig(
            provider_type="openai-compatible",
            base_url="https://gateway.example/v1",
            api_key="test-key",
            model_id="test-reranker",
            custom_headers={"X-Provider-Token": "custom-token"},
        )
    )

    await client.rerank("query", ["document"])

    assert route.calls[0].request.headers["x-provider-token"] == "custom-token"


@pytest.mark.asyncio
@respx.mock
async def test_rerank_raises_auth_error_on_401() -> None:
    respx.post("https://openrouter.ai/api/v1/rerank").mock(
        return_value=Response(401, json={"error": {"message": "unauthorized"}})
    )

    client = _make_client()

    with pytest.raises(ProviderAuthError):
        await client.rerank("query", ["doc 1"])


@pytest.mark.asyncio
@respx.mock
async def test_rerank_raises_validation_error_for_missing_fields() -> None:
    respx.post("https://openrouter.ai/api/v1/rerank").mock(
        return_value=Response(200, json={"results": [{"index": 0}]})
    )

    client = _make_client()

    with pytest.raises(ValidationError):
        await client.rerank("query", ["doc 1"])


@pytest.mark.asyncio
@respx.mock
async def test_rerank_raises_validation_error_for_out_of_range_index() -> None:
    respx.post("https://openrouter.ai/api/v1/rerank").mock(
        return_value=Response(
            200,
            json={"results": [{"index": 2, "relevance_score": 0.9}]},
        )
    )

    client = _make_client()

    with pytest.raises(ValidationError):
        await client.rerank("query", ["doc 1"])


def test_rerank_client_routes_any_nonbuiltin_provider_as_openai_compatible() -> None:
    client = RerankClient(
        RerankConfig(
            provider_type="cohere",
            base_url="https://api.cohere.com/v2",
            api_key="test-key",
            model_id="rerank-v3.5",
        )
    )

    assert client.runtime_provider_type == "openai-compatible"


def test_rerank_client_routes_nvidia_provider_as_openai_compatible() -> None:
    client = RerankClient(
        RerankConfig(
            provider_type="nvidia-ai-endpoints",
            base_url="https://integrate.api.nvidia.com/v1",
            api_key="test-key",
            model_id="nvidia/rerank-qa-mistral-4b",
        )
    )

    assert client.runtime_provider_type == "openai-compatible"


def test_resolve_rerank_url_handles_dashscope_and_explicit_suffixes() -> None:
    assert (
        resolve_rerank_url("https://dashscope.aliyuncs.com/compatible-api/v1")
        == "https://dashscope.aliyuncs.com/compatible-api/v1/reranks"
    )
    assert (
        resolve_rerank_url("https://dashscope-intl.aliyuncs.com/compatible-api/v1/")
        == "https://dashscope-intl.aliyuncs.com/compatible-api/v1/reranks"
    )
    assert (
        resolve_rerank_url("https://dashscope-us.aliyuncs.com/compatible-api/v1")
        == "https://dashscope-us.aliyuncs.com/compatible-api/v1/reranks"
    )
    assert (
        resolve_rerank_url("https://ws-123.cn-beijing.maas.aliyuncs.com/compatible-api/v1")
        == "https://ws-123.cn-beijing.maas.aliyuncs.com/compatible-api/v1/reranks"
    )
    assert (
        resolve_rerank_url("https://dashscope.aliyuncs.com/compatible-mode/v1")
        == "https://dashscope.aliyuncs.com/compatible-api/v1/reranks"
    )
    assert (
        resolve_rerank_url("https://dashscope-intl.aliyuncs.com/compatible-mode/v1/")
        == "https://dashscope-intl.aliyuncs.com/compatible-api/v1/reranks"
    )
    assert (
        resolve_rerank_url("https://ws-123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1")
        == "https://ws-123.cn-beijing.maas.aliyuncs.com/compatible-api/v1/reranks"
    )
    assert (
        resolve_rerank_url("https://dashscope.aliyuncs.com/compatible-api/v1?foo=bar")
        == "https://dashscope.aliyuncs.com/compatible-api/v1/reranks?foo=bar"
    )
    assert (
        resolve_rerank_url("https://dashscope.aliyuncs.com/compatible-api/v1/?foo=bar#frag")
        == "https://dashscope.aliyuncs.com/compatible-api/v1/reranks?foo=bar#frag"
    )
    assert (
        resolve_rerank_url("https://custom.example/v1/reranks")
        == "https://custom.example/v1/reranks"
    )
    assert (
        resolve_rerank_url("https://custom.example/v1/rerank/")
        == "https://custom.example/v1/rerank"
    )
    assert (
        resolve_rerank_url("https://custom.example/v1/rerank/?foo=bar")
        == "https://custom.example/v1/rerank?foo=bar"
    )
    assert (
        resolve_rerank_url("https://api.siliconflow.cn/v1")
        == "https://api.siliconflow.cn/v1/rerank"
    )
    assert (
        resolve_rerank_url("https://api.siliconflow.cn/v1?key=1")
        == "https://api.siliconflow.cn/v1/rerank?key=1"
    )
    assert (
        resolve_rerank_url("https://maas.aliyuncs.com.evil.example/v1")
        == "https://maas.aliyuncs.com.evil.example/v1/rerank"
    )


@pytest.mark.asyncio
@respx.mock
async def test_rerank_uses_plural_endpoint_for_dashscope() -> None:
    route = respx.post("https://dashscope.aliyuncs.com/compatible-api/v1/reranks").mock(
        return_value=Response(
            200,
            json={
                "model": "qwen3.7-text-rerank",
                "results": [{"index": 0, "relevance_score": 0.92}],
                "usage": {"total_tokens": 47},
            },
        )
    )
    client = RerankClient(
        RerankConfig(
            provider_type="openai-compatible",
            base_url="https://dashscope.aliyuncs.com/compatible-api/v1",
            api_key="test-key",
            model_id="qwen3.7-text-rerank",
        )
    )

    response = await client.rerank("query", ["doc 1"])

    assert route.called
    assert response.model == "qwen3.7-text-rerank"
    assert [(item.index, item.relevance_score) for item in response.results] == [(0, 0.92)]
