# -*- coding: utf-8 -*-
"""
Model Provider Service - 模型服务提供商业务逻辑层。

Service作为Executor，是唯一发起调用的地方，负责处理重试、熔断、fallback和观测。
"""

import json
from collections.abc import Mapping
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import httpx
from loguru import logger
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.encryption import EncryptionService
from app.core.errors import NotFoundError
from app.models.adapters.anthropic_compatible import ANTHROPIC_COMPATIBLE_PROVIDER_TYPES
from app.models.catalog import CatalogMatch, ModelProviderCatalogService
from app.models.services.openai_codex_service import (
    OPENAI_CODEX_API_BASE_URL,
    OPENAI_CODEX_PROVIDER_TYPE,
    OpenAICodexCredentialStore,
    get_openai_codex_access_token,
)
from app.models.entities.model_provider import ModelProvider
from app.models.registry import AdapterRegistry
from app.models.repos import model_provider_repo


CUSTOM_PROVIDER_TYPES = frozenset(
    {
        "openai-compatible",
        "openai-compatible-responses",
        "anthropic-compatible",
        "gemini-compatible",
    }
)


def _model_discovery_url(provider_type: str, base_url: str) -> str:
    """OpenCode lists models at the shared endpoint, outside protocol routes."""
    if provider_type not in {"opencode", "opencode-go"}:
        return base_url
    url = urlsplit(base_url)
    if url.hostname != "opencode.ai":
        return base_url
    root = "/inference/go" if provider_type == "opencode-go" else "/inference"
    if url.path.rstrip("/") in {
        f"{root}/openai/v1", f"{root}/anthropic/v1",
        f"{root}/google/v1", f"{root}/google/v1beta",
    }:
        return urlunsplit(url._replace(path=f"{root}/v1"))
    return base_url


def _get_model_discovery_provider_type(provider_type: str) -> str:
    if (
        provider_type == "anthropic-compatible"
        or provider_type in ANTHROPIC_COMPATIBLE_PROVIDER_TYPES
    ):
        return "anthropic-compatible"
    if provider_type == "openai-compatible-responses":
        return "openai-compatible-responses"
    if provider_type == "gemini-compatible":
        return "gemini-compatible"
    if provider_type == OPENAI_CODEX_PROVIDER_TYPE:
        return OPENAI_CODEX_PROVIDER_TYPE
    if provider_type == "requesty":
        return "requesty"
    if provider_type == "opper":
        return "opper"
    if provider_type == "aiapi-network":
        return "aiapi-network"
    return "openai-compatible"


class ModelProviderService:
    """模型服务提供商Service（Executor），负责执行调用和观测。"""

    def __init__(
        self,
        encryption_service: EncryptionService,
        catalog_service: ModelProviderCatalogService | None = None,
    ):
        """
        初始化服务。

        Args:
            encryption_service: 加密服务实例。
        """
        self.encryption_service = encryption_service
        self.catalog_service = catalog_service or ModelProviderCatalogService()

    # ========================
    # CRUD 操作
    # ========================

    async def get_all_providers(self, session: AsyncSession) -> list[ModelProvider]:
        """
        获取所有提供商。

        Args:
            session: 数据库 session。

        Returns:
            提供商列表。
        """
        return await model_provider_repo.get_all(session)

    async def get_catalog_match(self, provider: ModelProvider) -> CatalogMatch | None:
        return await self.catalog_service.match_saved_provider(
            provider.provider_type, provider.url
        )

    async def get_supported_task_types(
        self,
        provider: ModelProvider,
        catalog_match: CatalogMatch | None = None,
    ) -> list[str]:
        if provider.is_builtin:
            return ["embedding", "rerank"]
        if provider.provider_type == OPENAI_CODEX_PROVIDER_TYPE:
            return ["llm"]
        if provider.provider_type == "gemini-compatible":
            return ["llm"]
        if catalog_match is None:
            catalog_match = await self.get_catalog_match(provider)
        return self.catalog_service.get_supported_task_types(
            provider.provider_type,
            catalog_match,
        )

    async def get_effective_icon_path(
        self,
        provider: ModelProvider,
        catalog_match: CatalogMatch | None = None,
    ) -> str | None:
        if provider.provider_type == OPENAI_CODEX_PROVIDER_TYPE:
            return "/icons/model/catalog/openai.svg"
        if catalog_match is None:
            catalog_match = await self.get_catalog_match(provider)
        return catalog_match.icon_path if catalog_match else None

    def get_decrypted_custom_headers(self, provider: ModelProvider) -> dict[str, str]:
        """获取自定义提供商的请求头，不向 API 响应暴露值。"""
        if provider.provider_type not in CUSTOM_PROVIDER_TYPES:
            return {}

        encrypted_headers = provider.custom_headers_encrypted
        if not encrypted_headers:
            return {}

        try:
            payload = json.loads(self.encryption_service.decrypt(encrypted_headers))
        except Exception:
            logger.warning("Failed to decrypt custom headers for provider {}", provider.id)
            return {}

        if not isinstance(payload, dict):
            return {}
        return {
            key: value
            for key, value in payload.items()
            if isinstance(key, str) and isinstance(value, str)
        }

    def get_custom_header_names(self, provider: ModelProvider) -> list[str]:
        """获取已配置的自定义请求头名称。"""
        return list(self.get_decrypted_custom_headers(provider))

    @staticmethod
    def _normalize_custom_headers(
        provider_type: str,
        entries: list[dict[str, str]] | None,
        existing_headers: Mapping[str, str] | None = None,
    ) -> dict[str, str]:
        """清理请求头输入，并在更新时保留未重新填写的旧值。"""
        existing = dict(existing_headers or {})
        normalized: dict[str, str] = {}

        for entry in entries or []:
            key = entry.get("key", "").strip()
            value = entry.get("value", "")
            if not isinstance(value, str):
                raise ValueError("自定义请求头值必须是字符串")
            if not key and not value:
                continue
            if "\r" in key or "\n" in key or "\r" in value or "\n" in value:
                raise ValueError("自定义请求头不能包含换行符")
            if not key:
                continue

            existing_key = next(
                (name for name in existing if name.casefold() == key.casefold()),
                None,
            )
            if not value and existing_key is not None:
                normalized[key] = existing[existing_key]
            elif value:
                normalized[key] = value

        if provider_type not in CUSTOM_PROVIDER_TYPES and normalized:
            raise ValueError("自定义请求头仅支持自定义类型提供商")
        return normalized

    async def get_provider_by_id(
        self, session: AsyncSession, provider_id: str
    ) -> ModelProvider:
        """
        根据ID获取提供商。

        Args:
            session: 数据库session。
            provider_id: 提供商ID。

        Returns:
            提供商实例。

        Raises:
            NotFoundError: 如果提供商不存在。
        """
        provider = await model_provider_repo.get_by_id(session, provider_id)
        if not provider:
            raise NotFoundError(f"Provider with id {provider_id} not found")
        return provider

    async def create_provider(
        self,
        session: AsyncSession,
        name: str,
        url: str,
        api_key: str,
        provider_type: str,
        custom_headers: list[dict[str, str]] | None = None,
    ) -> ModelProvider:
        """
        创建提供商。

        Args:
            session: 数据库 session。
            name: 提供商名称。
            url: 服务 URL。
            api_key: API Key（明文）。
            provider_type: 提供商类型。
            custom_headers: 自定义请求头。

        Returns:
            创建的提供商实例。
        """
        if provider_type == OPENAI_CODEX_PROVIDER_TYPE:
            raise ValueError("OpenAI Codex 必须通过 OAuth 授权创建")
        url = await self._resolve_provider_url(provider_type, url)

        # 加密 API Key
        encrypted_key = self.encryption_service.encrypt(api_key) if api_key else ""
        normalized_headers = self._normalize_custom_headers(provider_type, custom_headers)
        encrypted_headers = (
            self.encryption_service.encrypt(json.dumps(normalized_headers, ensure_ascii=False))
            if normalized_headers
            else ""
        )

        provider = await model_provider_repo.create(
            session=session,
            name=name,
            url=url,
            api_key_encrypted=encrypted_key,
            provider_type=provider_type,
            custom_headers_encrypted=encrypted_headers,
        )
        await session.commit()
        return provider

    async def _resolve_provider_url(self, provider_type: str, url: str) -> str:
        if provider_type == OPENAI_CODEX_PROVIDER_TYPE:
            return OPENAI_CODEX_API_BASE_URL
        if provider_type in {
            "openai-compatible",
            "openai-compatible-responses",
            "anthropic-compatible",
            "gemini-compatible",
        }:
            return url

        try:
            catalog_provider = await self.catalog_service.get_provider(provider_type)
        except KeyError:
            return url

        return catalog_provider.api or url

    async def update_provider(
        self,
        session: AsyncSession,
        provider_id: str,
        name: str | None = None,
        url: str | None = None,
        api_key: str | None = None,
        provider_type: str | None = None,
        custom_headers: list[dict[str, str]] | None = None,
    ) -> ModelProvider:
        """
        更新提供商。

        Args:
            session: 数据库 session。
            provider_id: 提供商 ID。
            name: 提供商名称。
            url: 服务 URL。
            api_key: API Key（明文），如果提供则重新加密。
            provider_type: 提供商类型。
            custom_headers: 自定义请求头。

        Returns:
            更新后的提供商实例。

        Raises:
            NotFoundError: 如果提供商不存在。
        """
        existing = await model_provider_repo.get_by_id(session, provider_id)
        if existing is None:
            raise NotFoundError(f"Provider with id {provider_id} not found")
        if existing.is_builtin:
            raise ValueError("内置提供商不允许编辑")
        if existing.provider_type == OPENAI_CODEX_PROVIDER_TYPE:
            raise ValueError("OpenAI Codex 连接必须通过 OAuth 重新授权或断开")

        # 加密 API Key（如果提供）
        encrypted_key = None
        if api_key is not None:
            encrypted_key = self.encryption_service.encrypt(api_key) if api_key else ""

        effective_provider_type = provider_type or existing.provider_type
        if (
            effective_provider_type == "aiapi-network"
            and existing.provider_type != effective_provider_type
            and (api_key is None or not api_key.strip())
        ):
            # 已保存的 Key 属于之前的提供商，不能随类型切换发送给 AI API
            raise ValueError("切换到 AI API (aiapi.network) 时需要填写它的 API Key")
        if effective_provider_type == "aiapi-network" and existing.provider_type != effective_provider_type:
            # 新 Key 不能发送到之前提供商的地址
            url = await self._resolve_provider_url(effective_provider_type, url or existing.url)
        encrypted_headers = None
        if custom_headers is not None:
            normalized_headers = self._normalize_custom_headers(
                effective_provider_type,
                custom_headers,
                self.get_decrypted_custom_headers(existing),
            )
            encrypted_headers = (
                self.encryption_service.encrypt(
                    json.dumps(normalized_headers, ensure_ascii=False)
                )
                if normalized_headers
                else ""
            )
        elif effective_provider_type not in CUSTOM_PROVIDER_TYPES:
            encrypted_headers = ""

        provider = await model_provider_repo.update(
            session=session,
            provider_id=provider_id,
            name=name,
            url=url,
            api_key_encrypted=encrypted_key,
            custom_headers_encrypted=encrypted_headers,
            provider_type=provider_type,
        )

        if not provider:
            raise NotFoundError(f"Provider with id {provider_id} not found")

        await session.commit()
        return provider

    async def delete_provider(self, session: AsyncSession, provider_id: str) -> bool:
        """
        删除提供商。

        Args:
            session: 数据库 session。
            provider_id: 提供商 ID。

        Returns:
            是否确认 OAuth 撤销；无需撤销授权的提供商返回 True。

        Raises:
            NotFoundError: 如果提供商不存在。
            ValueError: 如果提供商为内置提供商，不允许删除。
        """
        provider = await model_provider_repo.get_by_id(session, provider_id)
        if provider is None:
            raise NotFoundError(f"Provider with id {provider_id} not found")
        if provider.is_builtin:
            raise ValueError("内置提供商不允许删除")
        if provider.provider_type == OPENAI_CODEX_PROVIDER_TYPE:
            return await OpenAICodexCredentialStore(self.encryption_service).revoke_and_delete(session, provider)
        success = await model_provider_repo.delete_by_id(session, provider_id)
        if not success:
            raise NotFoundError(f"Provider with id {provider_id} not found")
        await session.commit()
        return True

    # ========================
    # API Key 操作
    # ========================

    def get_decrypted_api_key(self, provider: ModelProvider) -> str | None:
        """
        获取解密后的 API Key。

        Args:
            provider: 提供商实例。

        Returns:
            解密后的 API Key，如果加密字段为空或解密失败返回 None。
        """
        if not provider.api_key_encrypted or provider.api_key_encrypted.strip() == "":
            return None

        try:
            return self.encryption_service.decrypt(provider.api_key_encrypted)
        except Exception as e:
            logger.warning(f"Failed to decrypt API key for provider {provider.id}: {e}")
            return None

    # ========================
    # 模型列表获取（Executor执行点）
    # ========================

    async def validate_and_get_models(
        self,
        provider_type: str,
        url: str,
        api_key: str,
        custom_headers: list[dict[str, str]] | None = None,
    ) -> list[dict[str, str]]:
        """
        验证提供商连接并获取模型列表。

        Args:
            provider_type: 提供商类型。
            url: 服务 URL。
            api_key: API Key（明文）。
            custom_headers: 自定义请求头。

        Returns:
            模型列表，每个模型为 {"id": "model-id", "name": "Model Name"} 格式。

        Raises:
            Exception: 如果连接验证失败。
        """
        url = await self._resolve_provider_url(provider_type, url)
        url = _model_discovery_url(provider_type, url)

        # 使用统一的Adapter获取模型
        runtime_provider_type = _get_model_discovery_provider_type(provider_type)
        adapter = AdapterRegistry.get_adapter(runtime_provider_type)
        request_headers = self._normalize_custom_headers(provider_type, custom_headers)

        try:
            async with httpx.AsyncClient(timeout=30.0) as client:
                # 默认获取LLM模型列表（用于连接验证）
                if request_headers:
                    return await adapter.get_llm_models(
                        client,
                        url,
                        api_key,
                        headers=request_headers,
                    )
                return await adapter.get_llm_models(client, url, api_key)
        except Exception as e:
            logger.error(f"验证提供商连接失败: {e}")
            raise

    async def get_available_models(
        self, provider: ModelProvider, task_type: str
    ) -> list[dict[str, str]]:
        """
        获取指定provider和task_type的可用模型列表（Executor执行点）。

        Args:
            provider: 提供商实例。
            task_type: 任务类型（llm、embedding 或 rerank）。

        Returns:
            模型列表。

        Raises:
            ValueError: 如果不支持该provider和task_type组合。
            Exception: 如果请求失败。
        """
        if provider.is_builtin:
            return self._builtin_available_models(task_type)

        if provider.provider_type == OPENAI_CODEX_PROVIDER_TYPE:
            if task_type != "llm":
                raise ValueError(
                    f"Provider '{provider.provider_type}' does not support task_type '{task_type}'"
                )
            access_token = await get_openai_codex_access_token(provider.id)
            adapter = AdapterRegistry.get_adapter(OPENAI_CODEX_PROVIDER_TYPE)
            async with httpx.AsyncClient(timeout=30.0) as client:
                return await adapter.get_llm_models(
                    client,
                    OPENAI_CODEX_API_BASE_URL,
                    access_token,
                )

        logger.info(
            f"Fetching available models for provider={provider.provider_type}, task_type={task_type}"
        )

        # 检查是否支持
        runtime_provider_type = _get_model_discovery_provider_type(provider.provider_type)
        if not AdapterRegistry.is_supported(runtime_provider_type, task_type):
            raise ValueError(
                f"Provider '{provider.provider_type}' does not support task_type '{task_type}'"
            )

        # 获取Adapter
        adapter = AdapterRegistry.get_adapter(runtime_provider_type)

        # 解密API Key
        api_key = self.encryption_service.decrypt(provider.api_key_encrypted)
        request_headers = self.get_decrypted_custom_headers(provider)
        discovery_url = _model_discovery_url(provider.provider_type, provider.url)

        # 创建HTTP客户端并执行请求
        try:
            async with httpx.AsyncClient(timeout=30.0) as client:
                # 根据task_type路由到对应方法
                if task_type == "llm":
                    if request_headers:
                        models = await adapter.get_llm_models(
                            client,
                            discovery_url,
                            api_key,
                            headers=request_headers,
                        )
                    else:
                        models = await adapter.get_llm_models(client, discovery_url, api_key)
                elif task_type == "rerank":
                    if request_headers:
                        models = await adapter.get_rerank_models(
                            client,
                            discovery_url,
                            api_key,
                            headers=request_headers,
                        )
                    else:
                        models = await adapter.get_rerank_models(client, discovery_url, api_key)
                else:
                    if request_headers:
                        models = await adapter.get_embedding_models(
                            client,
                            discovery_url,
                            api_key,
                            headers=request_headers,
                        )
                    else:
                        models = await adapter.get_embedding_models(client, discovery_url, api_key)

                logger.info(
                    f"Successfully fetched {len(models)} models for provider={provider.provider_type}, task_type={task_type}"
                )
                return models

        except Exception as e:
            logger.error(
                "Failed to fetch models for provider={}, task_type={}: {}",
                provider.provider_type,
                task_type,
                str(e),
                exc_info=True,
            )
            raise

    async def enrich_models_with_catalog_metadata(
        self,
        provider: ModelProvider,
        task_type: str,
        models: list[dict[str, str]],
    ) -> list[dict[str, Any]]:
        """按 model id 将远端返回模型与 catalog 元数据对齐。"""

        enriched_models: list[dict[str, Any]] = [
            {
                "id": model["id"],
                "name": model["name"],
                "task_type": task_type,
                "metadata": None,
            }
            for model in models
        ]

        if not models:
            return enriched_models

        catalog_match = await self.get_catalog_match(provider)
        if catalog_match is None:
            return enriched_models

        try:
            catalog_models = await self.catalog_service.get_provider_models(
                catalog_match.catalog_provider_type,
                task_type,
            )
        except KeyError:
            return enriched_models

        catalog_models_by_id = {
            model.model_id: model for model in catalog_models.models
        }

        for model in enriched_models:
            matched_model = catalog_models_by_id.get(model["id"])
            if matched_model is None:
                continue

            model["name"] = matched_model.display_name
            model["task_type"] = matched_model.task_type
            model["metadata"] = matched_model.metadata

        return self.catalog_service._sort_model_dicts_by_release_date(enriched_models)

    @staticmethod
    def _builtin_available_models(task_type: str) -> list[dict[str, str]]:
        """内置提供商的固定模型列表。"""
        from app.models.builtin import BUILTIN_MODELS

        return [
            {"id": spec.model_id, "name": spec.name}
            for spec in BUILTIN_MODELS
            if spec.task_type == task_type
        ]
