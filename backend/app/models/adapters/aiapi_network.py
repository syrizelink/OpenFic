"""
AI API (aiapi.network) Adapter - AI API (aiapi.network)适配器。
"""

from collections.abc import Mapping
from typing import Any

import httpx
from loguru import logger

from app.models.adapters.base import BaseAdapter


class AIAPINetworkAdapter(BaseAdapter):
    """AI API (aiapi.network)适配器，支持LLM和Embedding模型。"""

    @property
    def provider_type(self) -> str:
        return "aiapi-network"

    async def get_llm_models(
        self,
        client: httpx.AsyncClient,
        base_url: str,
        api_key: str,
        *,
        headers: Mapping[str, str] | None = None,
    ) -> list[dict[str, str]]:
        """获取LLM模型列表（/models端点中 type 为 text 的模型）。"""
        return await self._get_models(client, base_url, api_key, headers, "text")

    async def get_embedding_models(
        self,
        client: httpx.AsyncClient,
        base_url: str,
        api_key: str,
        *,
        headers: Mapping[str, str] | None = None,
    ) -> list[dict[str, str]]:
        """获取Embedding模型列表（/models端点中 type 为 embeddings 的模型）。"""
        return await self._get_models(client, base_url, api_key, headers, "embeddings")

    async def _get_models(
        self,
        client: httpx.AsyncClient,
        base_url: str,
        api_key: str,
        headers: Mapping[str, str] | None,
        model_type: str,
    ) -> list[dict[str, str]]:
        url = f"{self._normalize_url(base_url)}/models"
        try:
            response = await client.get(
                url, headers=self._build_auth_header(api_key, headers)
            )
            response.raise_for_status()
        except Exception as e:
            logger.error(f"Failed to fetch AI API (aiapi.network) models: {e}")
            raise

        data: list[dict[str, Any]] = response.json().get("data", [])
        return [
            {"id": model["id"], "name": model.get("name") or model["id"]}
            for model in data
            if model.get("id") and model.get("type") == model_type
        ]
