from dataclasses import dataclass
from collections.abc import AsyncIterator, Iterator
from typing import Any, cast
from urllib.parse import urlparse

from langchain_core.language_models import LanguageModelInput
from langchain_core.callbacks import AsyncCallbackManagerForLLMRun, CallbackManagerForLLMRun
from langchain_core.messages import AIMessageChunk, BaseMessage
from langchain_core.messages.ai import UsageMetadata
from langchain_core.runnables import Runnable

from app.core.ids import generate_id
from app.core.utils.tiktoken import seed_bundled_encodings
from app.models.adapters.anthropic_compatible import ANTHROPIC_COMPATIBLE_PROVIDER_TYPES
from app.models.clients.catalog_routing import resolve_chat_model_route
from app.models.clients.deepseek_payload import patch_deepseek_reasoning_payload
from app.models.clients.model_params import (
    DEFAULT_FREQUENCY_PENALTY,
    DEFAULT_MIN_P,
    DEFAULT_PRESENCE_PENALTY,
    DEFAULT_REPETITION_PENALTY,
    DEFAULT_TEMPERATURE,
    DEFAULT_TOP_A,
    DEFAULT_TOP_K,
    DEFAULT_TOP_P,
    ReasoningEffort,
    ReasoningEffortInput,
    is_non_default,
    normalize_reasoning_effort,
    with_default,
)
from app.models.helpers.openrouter_attribution import (
    OPENROUTER_APP_CATEGORIES,
    OPENROUTER_APP_TITLE,
    OPENROUTER_APP_URL,
)
from app.models.helpers.opper_attribution import get_opper_attribution_headers
from app.models.helpers.requesty_attribution import get_requesty_attribution_headers
from app.models.helpers.trustedrouter_attribution import (
    get_trustedrouter_attribution_headers,
)


@dataclass
class ModelConfig:
    provider_type: str
    base_url: str
    api_key: str
    model_id: str
    provider_id: str | None = None
    custom_headers: dict[str, str] | None = None
    session_id: str | None = None
    max_context_tokens: int | None = None
    temperature: float | None = DEFAULT_TEMPERATURE
    top_p: float | None = DEFAULT_TOP_P
    top_k: int | None = DEFAULT_TOP_K
    min_p: float | None = DEFAULT_MIN_P
    top_a: float | None = DEFAULT_TOP_A
    max_tokens: int | None = None
    frequency_penalty: float | None = DEFAULT_FREQUENCY_PENALTY
    presence_penalty: float | None = DEFAULT_PRESENCE_PENALTY
    repetition_penalty: float | None = DEFAULT_REPETITION_PENALTY
    reasoning_effort: ReasoningEffortInput | None = None
    llm_connect_timeout: float | None = None
    llm_chunk_timeout: float | None = None
    llm_request_timeout: float | None = None

    def __post_init__(self) -> None:
        if self.reasoning_effort == "off":
            self.reasoning_effort = "auto"
        self.temperature = with_default(self.temperature, DEFAULT_TEMPERATURE)
        self.top_p = with_default(self.top_p, DEFAULT_TOP_P)
        self.top_k = with_default(self.top_k, DEFAULT_TOP_K)
        self.min_p = with_default(self.min_p, DEFAULT_MIN_P)
        self.top_a = with_default(self.top_a, DEFAULT_TOP_A)
        self.frequency_penalty = with_default(
            self.frequency_penalty, DEFAULT_FREQUENCY_PENALTY
        )
        self.presence_penalty = with_default(
            self.presence_penalty, DEFAULT_PRESENCE_PENALTY
        )
        self.repetition_penalty = with_default(
            self.repetition_penalty, DEFAULT_REPETITION_PENALTY
        )


def _compact_kwargs(**kwargs: Any) -> dict[str, Any]:
    return {key: value for key, value in kwargs.items() if value is not None}


def _non_default(value: Any, default: Any) -> Any | None:
    return value if is_non_default(value, default) else None


def _enabled_reasoning_effort(config: ModelConfig) -> ReasoningEffort | None:
    if config.reasoning_effort is None:
        return None
    reasoning_effort = normalize_reasoning_effort(config.reasoning_effort)
    return None if reasoning_effort == "auto" else reasoning_effort


def _three_level_reasoning_effort(
    reasoning_effort: ReasoningEffort | None,
) -> str | None:
    if reasoning_effort is None:
        return None
    return "high" if reasoning_effort in {"xhigh", "max"} else reasoning_effort


def _request_timeout(config: ModelConfig | None = None) -> tuple[float, float]:
    from app.settings import settings

    return (
        config.llm_connect_timeout if config and config.llm_connect_timeout is not None else settings.llm_connect_timeout,
        config.llm_request_timeout if config and config.llm_request_timeout is not None else settings.llm_request_timeout,
    )


def _stream_chunk_timeout(config: ModelConfig | None = None) -> float | None:
    from app.settings import settings

    return config.llm_chunk_timeout if config and config.llm_chunk_timeout is not None else settings.llm_chunk_timeout


def _gemini_compatible_base_url(base_url: str) -> str:
    normalized_url = base_url.rstrip("/")
    return normalized_url.removesuffix("/v1beta")


def _application_user_agent() -> str:
    from app.settings import settings

    return f"{settings.app_name}/{settings.app_version}"


def _set_header(headers: dict[str, str], name: str, value: str) -> None:
    for existing_name in tuple(headers):
        if existing_name.lower() == name.lower():
            del headers[existing_name]
    headers[name] = value


def _is_opencode_provider(config: ModelConfig) -> bool:
    if config.provider_type.lower().startswith("opencode"):
        return True
    return (urlparse(config.base_url).hostname or "").lower() == "opencode.ai"


def _model_request_headers(config: ModelConfig) -> dict[str, str]:
    headers = dict(config.custom_headers or {})
    if config.provider_type == "requesty":
        headers = {**get_requesty_attribution_headers(), **headers}
    elif config.provider_type == "opper":
        headers = {**get_opper_attribution_headers(), **headers}
    elif config.provider_type == "trustedrouter":
        headers = {**get_trustedrouter_attribution_headers(), **headers}
    _set_header(headers, "User-Agent", _application_user_agent())
    is_opencode_provider = _is_opencode_provider(config)
    if is_opencode_provider:
        if not config.session_id:
            config.session_id = f"openfic-{generate_id()}"
        _set_header(headers, "x-opencode-session", config.session_id)
    return headers


def _update_http_client_headers(client: Any, headers: dict[str, str]) -> None:
    request_client = getattr(client, "_client", client)
    client_headers = getattr(request_client, "headers", None)
    if client_headers is not None:
        client_headers.update(headers)


def _openai_compatible_kwargs(
    config: ModelConfig, *, base_url: str | None = None
) -> dict[str, Any]:
    kwargs = _compact_kwargs(
        model=config.model_id,
        api_key=config.api_key,
        base_url=(config.base_url if base_url is None else base_url) or None,
        default_headers=_model_request_headers(config),
        temperature=_non_default(config.temperature, DEFAULT_TEMPERATURE),
        top_p=_non_default(config.top_p, DEFAULT_TOP_P),
        max_tokens=config.max_tokens,
        frequency_penalty=_non_default(
            config.frequency_penalty, DEFAULT_FREQUENCY_PENALTY
        ),
        presence_penalty=_non_default(config.presence_penalty, DEFAULT_PRESENCE_PENALTY),
        reasoning_effort=_enabled_reasoning_effort(config),
        max_retries=0,
        stream_usage=True,
        stream_chunk_timeout=_stream_chunk_timeout(config),
        timeout=_request_timeout(config),
    )
    extra_body = {
        name: value
        for name, value, default in (
            ("top_k", config.top_k, DEFAULT_TOP_K),
            ("min_p", config.min_p, DEFAULT_MIN_P),
            ("top_a", config.top_a, DEFAULT_TOP_A),
            ("repetition_penalty", config.repetition_penalty, DEFAULT_REPETITION_PENALTY),
        )
        if is_non_default(value, default)
    }
    if extra_body:
        kwargs["extra_body"] = extra_body
    return kwargs


def _has_google_thought_signature(extra_content: dict) -> bool:
    """True when `extra_content` carries a non-empty Gemini thought signature."""
    google = extra_content.get("google")
    if not isinstance(google, dict):
        return False
    signature = google.get("thought_signature")
    return isinstance(signature, str) and bool(signature)


def create_chat_model(config: ModelConfig) -> Runnable[LanguageModelInput, BaseMessage]:
    seed_bundled_encodings()
    route = resolve_chat_model_route(config.provider_type, config.model_id, config.base_url)
    provider = route.provider_type
    base_url = route.base_url
    reasoning_effort = _enabled_reasoning_effort(config)

    if (
        provider == "anthropic"
        or provider == "anthropic-compatible"
        or provider in ANTHROPIC_COMPATIBLE_PROVIDER_TYPES
    ):
        from langchain_anthropic import ChatAnthropic

        return ChatAnthropic(**_compact_kwargs(
            model=config.model_id,
            api_key=config.api_key,
            base_url=base_url or None,
            default_headers=_model_request_headers(config),
            temperature=_non_default(config.temperature, DEFAULT_TEMPERATURE),
            top_p=_non_default(config.top_p, DEFAULT_TOP_P),
            top_k=_non_default(config.top_k, DEFAULT_TOP_K),
            # Leave unset so langchain_anthropic picks the model profile's output limit.
            max_tokens=config.max_tokens,
            effort=reasoning_effort,
            max_retries=0,
            timeout=_request_timeout(config)[1],
        ))

    if provider == "google-genai":
        from langchain_google_genai import ChatGoogleGenerativeAI

        google_kwargs = _compact_kwargs(
            model=config.model_id,
            google_api_key=config.api_key,
            temperature=_non_default(config.temperature, DEFAULT_TEMPERATURE),
            top_p=_non_default(config.top_p, DEFAULT_TOP_P),
            top_k=_non_default(config.top_k, DEFAULT_TOP_K),
            max_output_tokens=config.max_tokens,
            thinking_level=_three_level_reasoning_effort(reasoning_effort),
            additional_headers=_model_request_headers(config),
            max_retries=1,
        )
        if base_url:
            google_kwargs["client_options"] = {"api_endpoint": base_url}
        return ChatGoogleGenerativeAI(**google_kwargs)

    if provider == "gemini-compatible":
        from langchain_google_genai import ChatGoogleGenerativeAI

        gemini_kwargs = _compact_kwargs(
            model=config.model_id,
            google_api_key=config.api_key,
            temperature=_non_default(config.temperature, DEFAULT_TEMPERATURE),
            top_p=_non_default(config.top_p, DEFAULT_TOP_P),
            top_k=_non_default(config.top_k, DEFAULT_TOP_K),
            max_output_tokens=config.max_tokens,
            thinking_level=_three_level_reasoning_effort(reasoning_effort),
            additional_headers=_model_request_headers(config),
            max_retries=0,
            api_version=route.google_api_version,
        )
        if base_url:
            gemini_kwargs["client_options"] = {
                "api_endpoint": _gemini_compatible_base_url(base_url)
            }
        return ChatGoogleGenerativeAI(**gemini_kwargs)

    if provider == "deepseek":
        from langchain_deepseek import ChatDeepSeek

        class ChatDeepSeekWithReasoningPayload(ChatDeepSeek):
            def _get_request_payload(
                self,
                input_: Any,
                *,
                stop: list[str] | None = None,
                **kwargs: Any,
            ) -> dict[str, Any]:
                payload = super()._get_request_payload(input_, stop=stop, **kwargs)
                patch_deepseek_reasoning_payload(input_, payload)
                return payload

        return ChatDeepSeekWithReasoningPayload(**_compact_kwargs(
            model=config.model_id,
            api_key=config.api_key,
            base_url=base_url or None,
            default_headers=_model_request_headers(config),
            temperature=_non_default(config.temperature, DEFAULT_TEMPERATURE),
            max_tokens=config.max_tokens,
            reasoning_effort=reasoning_effort,
            max_retries=0,
            stream_usage=True,
            stream_chunk_timeout=_stream_chunk_timeout(config),
            timeout=_request_timeout(config),
        ))

    if provider == "mistral":
        from langchain_mistralai import ChatMistralAI

        mistral_kwargs = _compact_kwargs(
            model=config.model_id,
            api_key=config.api_key,
            base_url=base_url or None,
            temperature=_non_default(config.temperature, DEFAULT_TEMPERATURE),
            top_p=_non_default(config.top_p, DEFAULT_TOP_P),
            max_tokens=config.max_tokens,
            max_retries=0,
            timeout=_request_timeout(config)[1],
        )
        if reasoning_effort:
            mistral_kwargs["model_kwargs"] = {"reasoning_effort": reasoning_effort}
        model = ChatMistralAI(**mistral_kwargs)
        headers = _model_request_headers(config)
        _update_http_client_headers(model.client, headers)
        _update_http_client_headers(model.async_client, headers)
        return model

    if provider == "openrouter":
        from langchain_openrouter import ChatOpenRouter

        model = ChatOpenRouter(**_compact_kwargs(
            model=config.model_id,
            api_key=config.api_key,
            base_url=base_url or None,
            app_url=OPENROUTER_APP_URL,
            app_title=OPENROUTER_APP_TITLE,
            app_categories=list(OPENROUTER_APP_CATEGORIES),
            temperature=_non_default(config.temperature, DEFAULT_TEMPERATURE),
            top_p=_non_default(config.top_p, DEFAULT_TOP_P),
            max_tokens=config.max_tokens,
            frequency_penalty=_non_default(
                config.frequency_penalty, DEFAULT_FREQUENCY_PENALTY
            ),
            presence_penalty=_non_default(
                config.presence_penalty, DEFAULT_PRESENCE_PENALTY
            ),
            reasoning={"effort": reasoning_effort} if reasoning_effort else None,
            max_retries=0,
            timeout=int(_request_timeout(config)[1] * 1000),
        ))
        headers = _model_request_headers(config)
        _update_http_client_headers(model.client.sdk_configuration.client, headers)
        _update_http_client_headers(model.client.sdk_configuration.async_client, headers)
        return model

    if provider == "groq":
        from langchain_groq import ChatGroq

        groq_kwargs = _compact_kwargs(
            model=config.model_id,
            api_key=config.api_key,
            base_url=base_url or None,
            temperature=_non_default(config.temperature, DEFAULT_TEMPERATURE),
            max_tokens=config.max_tokens,
            reasoning_effort=_three_level_reasoning_effort(reasoning_effort),
            max_retries=0,
            timeout=_request_timeout(config),
            default_headers=_model_request_headers(config),
        )
        if config.top_p is not None:
            groq_kwargs["model_kwargs"] = {"top_p": config.top_p}
        return ChatGroq(**groq_kwargs)

    if provider == "cohere":
        from langchain_cohere import ChatCohere

        class ChatCohereWithThinking(ChatCohere):
            @property
            def _default_params(self) -> dict[str, Any]:
                params = super()._default_params
                if reasoning_effort:
                    params["thinking"] = {
                        "type": "enabled",
                        "token_budget": {
                            "low": 1024,
                            "medium": 4096,
                            "high": 8192,
                            "xhigh": 16384,
                            "max": 16384,
                        }[reasoning_effort],
                    }
                return params

        cohere_kwargs = _compact_kwargs(
            model=config.model_id,
            cohere_api_key=config.api_key,
            user_agent=_application_user_agent(),
            base_url=base_url or None,
            temperature=_non_default(config.temperature, DEFAULT_TEMPERATURE),
        )
        if config.max_tokens is not None:
            cohere_kwargs["model_kwargs"] = {"max_tokens": config.max_tokens}
        return ChatCohereWithThinking(**cohere_kwargs)

    if provider == "amazon-nova":
        from langchain_amazon_nova import ChatAmazonNova

        model = ChatAmazonNova(**_compact_kwargs(
            model=config.model_id,
            api_key=config.api_key,
            base_url=base_url or None,
            temperature=_non_default(config.temperature, DEFAULT_TEMPERATURE),
            top_p=_non_default(config.top_p, DEFAULT_TOP_P),
            max_tokens=config.max_tokens,
            reasoning_effort=_three_level_reasoning_effort(reasoning_effort),
            max_retries=0,
        ))
        headers = _model_request_headers(config)
        _update_http_client_headers(model.client, headers)
        _update_http_client_headers(model.async_client, headers)
        return model

    if provider == "openai-compatible-responses":
        from langchain_openai import ChatOpenAI

        kwargs = _openai_compatible_kwargs(config, base_url=base_url)
        # The Responses SDK rejects Chat Completions penalty parameters locally.
        kwargs.pop("frequency_penalty", None)
        kwargs.pop("presence_penalty", None)
        return ChatOpenAI(**kwargs, use_responses_api=True)

    if provider == "openai-codex":
        from app.models.clients.openai_codex import OpenAICodexChatModel

        return OpenAICodexChatModel(
            model=config.model_id,
            api_key=config.api_key,
            provider_id=config.provider_id,
            base_url=base_url or "https://api.openai.com/v1",
            reasoning_effort=reasoning_effort,
            default_headers=_model_request_headers(config),
            connect_timeout=_request_timeout(config)[0],
            request_timeout=_request_timeout(config)[1],
        )

    if provider == "nvidia-ai-endpoints":
        from langchain_nvidia_ai_endpoints import ChatNVIDIA

        nvidia_kwargs = _compact_kwargs(
            model=config.model_id,
            api_key=config.api_key,
            base_url=base_url or None,
            temperature=_non_default(config.temperature, DEFAULT_TEMPERATURE),
            top_p=_non_default(config.top_p, DEFAULT_TOP_P),
            max_completion_tokens=config.max_tokens,
            default_headers=_model_request_headers(config),
        )
        model = ChatNVIDIA(**nvidia_kwargs)
        return model.with_thinking_mode(enabled=True) if reasoning_effort else model

    # OpenAI-compatible fallback (openai, huggingface, openai-compatible, unknown)
    from langchain_core.messages import AIMessage as _AIMessage
    from langchain_core.outputs import ChatGenerationChunk, ChatResult
    from langchain_openai import ChatOpenAI as _ChatOpenAI

    # Only record thought signatures for the Gemini-via-OpenAI-compatible
    # route: other provider types and endpoints must not see extra fields.
    # Match on the URL hostname, not the whole URL string, so the host
    # appearing in a path or as a suffix of another domain cannot misfire.
    _record_tool_call_extra_content = provider == "openai-compatible" and (
        isinstance(base_url, str)
        and (urlparse(base_url).hostname or "").lower()
        == "generativelanguage.googleapis.com"
    )

    class ChatOpenAI(_ChatOpenAI):
        def _stream(
            self,
            messages: list[BaseMessage],
            stop: list[str] | None = None,
            run_manager: CallbackManagerForLLMRun | None = None,
            **kwargs: Any,
        ) -> Iterator[ChatGenerationChunk]:
            usage: UsageMetadata | None = None
            for chunk in super()._stream(messages, stop=stop, **kwargs):
                if isinstance(chunk.message, AIMessageChunk) and chunk.message.usage_metadata:
                    usage = chunk.message.usage_metadata
                    chunk.message.usage_metadata = None
                if run_manager:
                    run_manager.on_llm_new_token(
                        chunk.text, chunk=chunk, logprobs=(chunk.generation_info or {}).get("logprobs")
                    )
                yield chunk
            if usage is not None:
                chunk = ChatGenerationChunk(message=AIMessageChunk(content="", usage_metadata=usage))
                if run_manager:
                    run_manager.on_llm_new_token(chunk.text, chunk=chunk)
                yield chunk

        async def _astream(
            self,
            messages: list[BaseMessage],
            stop: list[str] | None = None,
            run_manager: AsyncCallbackManagerForLLMRun | None = None,
            **kwargs: Any,
        ) -> AsyncIterator[ChatGenerationChunk]:
            usage: UsageMetadata | None = None
            async for chunk in super()._astream(messages, stop=stop, **kwargs):
                if isinstance(chunk.message, AIMessageChunk) and chunk.message.usage_metadata:
                    usage = chunk.message.usage_metadata
                    chunk.message.usage_metadata = None
                if run_manager:
                    await run_manager.on_llm_new_token(
                        chunk.text, chunk=chunk, logprobs=(chunk.generation_info or {}).get("logprobs")
                    )
                yield chunk
            if usage is not None:
                chunk = ChatGenerationChunk(message=AIMessageChunk(content="", usage_metadata=usage))
                if run_manager:
                    await run_manager.on_llm_new_token(chunk.text, chunk=chunk)
                yield chunk

        def _convert_chunk_to_generation_chunk(
            self,
            chunk: dict,
            default_chunk_class: type,
            base_generation_info: dict | None,
        ) -> ChatGenerationChunk | None:
            generation_chunk = super()._convert_chunk_to_generation_chunk(
                chunk,
                default_chunk_class,
                base_generation_info,
            )
            if generation_chunk is None:
                return None

            choices = chunk.get("choices")
            if not isinstance(choices, list) or not choices:
                return generation_chunk
            choice = choices[0]
            if not isinstance(choice, dict):
                return generation_chunk
            delta = choice.get("delta")
            reasoning_content = (
                delta.get("reasoning_content")
                if isinstance(delta, dict)
                else None
            )
            if isinstance(reasoning_content, str):
                generation_chunk.message.additional_kwargs["reasoning_content"] = (
                    reasoning_content
                )
            self._stash_tool_call_extra_content(
                generation_chunk.message.additional_kwargs,
                delta.get("tool_calls") if isinstance(delta, dict) else None,
            )
            return generation_chunk

        def _create_chat_result(
            self,
            response: dict | Any,
            generation_info: dict | None = None,
        ) -> ChatResult:
            result = super()._create_chat_result(response, generation_info)
            if not _record_tool_call_extra_content:
                return result
            response_dict = (
                response
                if isinstance(response, dict)
                # `parsed` may hold arbitrary Pydantic models from structured
                # output; mirror the upstream exclusion so this second dump
                # does not serialize it.
                else response.model_dump(
                    exclude={"choices": {"__all__": {"message": {"parsed"}}}}
                )
            )
            choices = response_dict.get("choices")
            if not isinstance(choices, list):
                return result
            for choice, generation in zip(choices, result.generations, strict=False):
                message = choice.get("message") if isinstance(choice, dict) else None
                self._stash_tool_call_extra_content(
                    generation.message.additional_kwargs,
                    message.get("tool_calls") if isinstance(message, dict) else None,
                )
            return result

        def _get_request_payload(
            self,
            input_: Any,
            *,
            stop: list[str] | None = None,
            **kwargs: Any,
        ) -> dict[str, Any]:
            payload = super()._get_request_payload(input_, stop=stop, **kwargs)
            if not _record_tool_call_extra_content:
                return payload
            if isinstance(input_, list):
                source_messages = input_
            elif hasattr(input_, "to_messages"):
                source_messages = input_.to_messages()
            else:
                return payload

            payload_messages = payload.get("messages")
            if not isinstance(payload_messages, list):
                return payload

            for source, target in zip(source_messages, payload_messages, strict=False):
                if not isinstance(source, _AIMessage) or not isinstance(target, dict):
                    continue
                extra_by_id = source.additional_kwargs.get("tool_call_extra_content")
                if not isinstance(extra_by_id, dict) or not extra_by_id:
                    continue
                target_tool_calls = target.get("tool_calls")
                if not isinstance(target_tool_calls, list):
                    continue
                for target_tool_call in target_tool_calls:
                    if not isinstance(target_tool_call, dict):
                        continue
                    extra_content = extra_by_id.get(target_tool_call.get("id"))
                    if isinstance(extra_content, dict) and extra_content:
                        cast(dict[str, Any], target_tool_call)["extra_content"] = (
                            extra_content
                        )
            return payload

        @staticmethod
        def _stash_tool_call_extra_content(
            additional_kwargs: dict,
            raw_tool_calls: Any,
        ) -> None:
            """Keep per-tool-call `extra_content` (e.g. Gemini thought signatures).

            langchain-openai drops `extra_content` when converting responses,
            but OpenAI-compatible Gemini 3 endpoints reject the follow-up
            request when a required thought signature is not sent back.
            Stash it by tool call id so `_get_request_payload` can restore it.
            Only entries carrying a non-empty
            `extra_content.google.thought_signature` are kept.
            """
            if not _record_tool_call_extra_content:
                return
            if not isinstance(raw_tool_calls, list):
                return
            extra_by_id: dict[str, Any] = {}
            for raw_tool_call in raw_tool_calls:
                if not isinstance(raw_tool_call, dict):
                    continue
                extra_content = raw_tool_call.get("extra_content")
                if not isinstance(extra_content, dict) or not extra_content:
                    continue
                if not _has_google_thought_signature(extra_content):
                    continue
                tool_call_id = raw_tool_call.get("id")
                if isinstance(tool_call_id, str) and tool_call_id:
                    extra_by_id[tool_call_id] = extra_content
            if not extra_by_id:
                return
            stored = additional_kwargs.setdefault("tool_call_extra_content", {})
            if isinstance(stored, dict):
                stored.update(extra_by_id)

    return ChatOpenAI(**_openai_compatible_kwargs(config, base_url=base_url))
