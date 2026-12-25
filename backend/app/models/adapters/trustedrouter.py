"""
TrustedRouter Adapter - TrustedRouter API适配器。
"""

from collections.abc import Mapping
from typing import Any

import httpx
from loguru import logger

from app.models.adapters.base import BaseAdapter
from app.models.helpers.trustedrouter_attribution import (
    get_trustedrouter_attribution_headers,
)


class TrustedRouterAdapter(BaseAdapter):
    """TrustedRouter API适配器，支持LLM、Embedding和Rerank模型。"""

    @property
    def provider_type(self) -> str:
        return "trustedrouter"

    async def get_llm_models(
        self,
        client: httpx.AsyncClient,
        base_url: str,
        api_key: str,
        *,
        headers: Mapping[str, str] | None = None,
    ) -> list[dict[str, str]]:
        """获取LLM模型列表（/models端点中输出包含 text 的模型）。"""
        return await self._get_models(client, base_url, api_key, headers, "text")

    async def get_embedding_models(
        self,
        client: httpx.AsyncClient,
        base_url: str,
        api_key: str,
        *,
        headers: Mapping[str, str] | None = None,
    ) -> list[dict[str, str]]:
        """获取Embedding模型列表（/models端点中输出为 embedding 的模型）。"""
        return await self._get_models(client, base_url, api_key, headers, "embedding")

    async def get_rerank_models(
        self,
        client: httpx.AsyncClient,
        base_url: str,
        api_key: str,
        *,
        headers: Mapping[str, str] | None = None,
    ) -> list[dict[str, str]]:
        """获取Rerank模型列表（/models端点中输出为 scores 的模型）。"""
        return await self._get_models(client, base_url, api_key, headers, "scores")

    def supports_rerank(self) -> bool:
        return True

    async def _get_models(
        self,
        client: httpx.AsyncClient,
        base_url: str,
        api_key: str,
        headers: Mapping[str, str] | None,
        output: str,
    ) -> list[dict[str, str]]:
        url = f"{self._normalize_url(base_url)}/models"

        try:
            response = await client.get(
                url,
                headers={
                    **get_trustedrouter_attribution_headers(),
                    **self._build_auth_header(api_key, headers),
                },
            )
            response.raise_for_status()
            data = response.json().get("data", [])
        except Exception as e:
            logger.error(f"Failed to fetch TrustedRouter models: {e}")
            raise

        return [
            {"id": model["id"], "name": model.get("name") or model["id"]}
            for model in data
            if model.get("id") and output in self._output_types(model)
        ]

    @staticmethod
    def _output_types(model: dict[str, Any]) -> list[str]:
        # architecture.modality 形如 "text+image->text"、"text->embedding"、"text->scores"。
        architecture = model.get("architecture") or {}
        modality = str(architecture.get("modality") or "text->text")
        return modality.rpartition("->")[2].split("+")
