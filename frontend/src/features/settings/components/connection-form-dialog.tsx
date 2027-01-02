import { zodResolver } from "@hookform/resolvers/zod";
import { Dialog, Flex, Button, Text, TextField, Box } from "@radix-ui/themes";
import { Check, Plus, Trash2, X, Component } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { useFieldArray, useForm, Controller, useWatch } from "react-hook-form";
import { useTranslation } from "react-i18next";
import { z } from "zod";

import { ProviderIdSelect, Spinner } from "@/components";
import { showErrorToast } from "@/components/toast";
import type { ModelProvider, ModelProviderCatalogProvider } from "@/lib/model.types";

import { validateProvider } from "../lib/model-api";
import { ProviderIcon } from "../lib/provider-icons";
import { getProviderUrl, isCustomProviderType, OPENAI_ICON_PATH } from "../lib/provider-utils";

import "./connection-form-dialog.css";

function requiresProviderUrl(
  providerType: string,
  catalogProviders?: ModelProviderCatalogProvider[],
): boolean {
  return Boolean(providerType) && !getProviderUrl(providerType, catalogProviders);
}

const connectionSchema = z.object({
  name: z.string().optional(),
  url: z.string().optional(),
  apiKey: z.string().optional(),
  providerType: z.string().min(1, "providerTypeRequired"),
  customHeaders: z.array(
    z.object({
      key: z.string(),
      value: z.string(),
    }),
  ),
});

type ConnectionFormData = z.infer<typeof connectionSchema>;

const MASKED_CUSTOM_HEADER_VALUE = "••••••••";

function serializeCustomHeaders(headers: ConnectionFormData["customHeaders"]) {
  return headers
    .filter((header) => header.key.trim())
    .map((header) => ({
      key: header.key,
      value: header.value === MASKED_CUSTOM_HEADER_VALUE ? "" : header.value,
    }));
}

interface ConnectionFormDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  connection?: ModelProvider;
  catalogProviders?: ModelProviderCatalogProvider[];
  isCatalogLoading?: boolean;
  onSubmit: (data: FormData) => Promise<void>;
  isSubmitting: boolean;
  isAgentSettingsLocked: boolean;
  oauthContent: ReactNode;
  isOAuthAuthenticating: boolean;
  defaultProviderType?: string;
}

export function ConnectionFormDialog({
  open,
  onOpenChange,
  connection,
  catalogProviders,
  isCatalogLoading = false,
  onSubmit,
  isSubmitting,
  isAgentSettingsLocked,
  oauthContent,
  isOAuthAuthenticating,
  defaultProviderType = "",
}: ConnectionFormDialogProps) {
  const { t } = useTranslation();
  const isEditing = !!connection;

  const [validationStatus, setValidationStatus] = useState<
    "idle" | "validating" | "success" | "error"
  >("idle");

  const initialFormValues = useMemo<ConnectionFormData>(
    () =>
      connection
        ? {
            name: connection.name || "",
            url: connection.url || "",
            apiKey: "",
            providerType: connection.providerType || "",
            customHeaders: (connection.customHeaderNames || []).map((key) => ({
              key,
              value: MASKED_CUSTOM_HEADER_VALUE,
            })),
          }
        : {
            name: "",
            url: "",
            apiKey: "",
            providerType: defaultProviderType,
            customHeaders: [],
          },
    [connection, defaultProviderType],
  );

  const {
    control,
    handleSubmit,
    formState: { errors },
    getValues,
    reset,
    setValue,
  } = useForm<ConnectionFormData>({
    resolver: zodResolver(connectionSchema),
    values: initialFormValues,
  });

  const {
    fields: customHeaderFields,
    append,
    remove,
  } = useFieldArray({
    control,
    name: "customHeaders",
  });

  const providerType = useWatch({ control, name: "providerType" });
  const isOAuthProvider = providerType === "openai-codex";
  const url = useWatch({ control, name: "url" });
  const apiKey = useWatch({ control, name: "apiKey" });
  const selectedCatalogProvider = useMemo(
    () => catalogProviders?.find((provider) => provider.providerType === providerType),
    [catalogProviders, providerType],
  );
  const providerIconPath =
    selectedCatalogProvider?.iconPath ||
    connection?.iconPath ||
    (isOAuthProvider
      ? (catalogProviders?.find((provider) => provider.providerType === "openai")?.iconPath ??
        OPENAI_ICON_PATH)
      : null);

  // 切换到需要用户提供地址的提供商时，只清空一次 URL。
  useEffect(() => {
    if (!providerType) return;

    if (requiresProviderUrl(providerType, catalogProviders)) {
      if (!isEditing || connection?.providerType !== providerType) {
        setValue("url", "");
      }
    }
  }, [providerType, catalogProviders, setValue, isEditing, connection]);

  // 当提供商类型改变时，自动设置固定 URL
  useEffect(() => {
    if (!providerType || requiresProviderUrl(providerType, catalogProviders)) {
      return;
    }

    // 其他提供商类型，使用固定 URL
    const fixedUrl = getProviderUrl(providerType, catalogProviders);
    if (fixedUrl) {
      // 在新建模式下，自动设置固定 URL
      // 在编辑模式下，如果当前 URL 为空或者是固定 URL，则更新为新的固定 URL
      if (!isEditing) {
        setValue("url", fixedUrl);
      } else {
        // 编辑模式下，检查当前 URL 是否为空或等于旧的固定 URL
        const currentUrl = url;
        const oldFixedUrl = connection?.providerType
          ? getProviderUrl(connection.providerType, catalogProviders)
          : null;

        // 如果当前 URL 为空，或者是旧的固定 URL，则更新为新的固定 URL
        if (!currentUrl || currentUrl.trim() === "" || currentUrl === oldFixedUrl) {
          setValue("url", fixedUrl);
        }
      }
    }
  }, [providerType, setValue, isEditing, url, connection, catalogProviders]);

  // 验证连接
  const handleValidate = useCallback(async () => {
    const formData = getValues();

    if (!formData.providerType) {
      return;
    }

    // 确定要使用的 URL
    let validateUrl = formData.url;
    if (!validateUrl || validateUrl.trim() === "") {
      const fixedUrl = getProviderUrl(formData.providerType, catalogProviders);
      if (fixedUrl) {
        validateUrl = fixedUrl;
      } else {
        // OpenAI 兼容模式必须提供 URL
        setValidationStatus("error");
        showErrorToast(t("connections.validateFailed"), t("connections.urlRequired"));
        return;
      }
    }

    // 如果没有apiKey且是新建模式，显示错误
    if (!isEditing && !formData.apiKey) {
      setValidationStatus("error");
      showErrorToast(t("connections.validateFailed"), t("connections.apiKeyRequired"));
      return;
    }

    setValidationStatus("validating");

    try {
      // 通过后端验证连接（后端会访问 URL/models 接口）
      const result = await validateProvider({
        provider_type: formData.providerType,
        url: validateUrl,
        api_key: formData.apiKey || "", // 编辑时可以为空
        custom_headers: isCustomProviderType(formData.providerType)
          ? serializeCustomHeaders(formData.customHeaders)
          : [],
      });

      if (result.success) {
        setValidationStatus("success");
      } else {
        setValidationStatus("error");
        showErrorToast(t("connections.validateFailed"), result.message);
      }
    } catch (error) {
      setValidationStatus("error");
      showErrorToast(t("connections.validateFailed"), error);
    }
  }, [catalogProviders, getValues, isEditing, t]);

  // 提交表单
  const onFormSubmit = useCallback(
    async (data: ConnectionFormData) => {
      if (data.providerType === "openai-codex") return;
      if (!isEditing && !data.apiKey?.trim()) {
        return;
      }
      if (
        data.providerType === "aiapi-network" &&
        initialFormValues.providerType !== data.providerType &&
        !data.apiKey?.trim()
      ) {
        // 已保存的 Key 属于之前的提供商
        showErrorToast(t("connections.updateFailed"), t("connections.apiKeyRequired"));
        return;
      }

      const formData = new FormData();

      formData.append("name", data.name || "");

      // 确定要使用的 URL
      let finalUrl = data.url;
      if (!finalUrl || finalUrl.trim() === "") {
        // 如果没有 URL，尝试从提供商类型获取固定 URL
        const fixedUrl = getProviderUrl(data.providerType, catalogProviders);
        if (fixedUrl) {
          finalUrl = fixedUrl;
        }
      }

      if (!finalUrl) {
        // 如果还是没有 URL，这是错误情况
        setValidationStatus("error");
        return;
      }

      formData.append("url", finalUrl);
      formData.append("provider_type", data.providerType);

      // 只有在提供了 API Key 时才包含它
      if (data.apiKey) {
        formData.append("api_key", data.apiKey);
      }

      if (isCustomProviderType(data.providerType)) {
        formData.append(
          "custom_headers",
          JSON.stringify(serializeCustomHeaders(data.customHeaders)),
        );
      }

      await onSubmit(formData);
      reset();
      setValidationStatus("idle");
    },
    [catalogProviders, initialFormValues, isEditing, onSubmit, reset, t],
  );

  const handleOpenChange = useCallback(
    (newOpen: boolean) => {
      if (!newOpen) {
        setValidationStatus("idle");
      }
      onOpenChange(newOpen);
    },
    [onOpenChange],
  );

  const canValidate = useMemo(() => {
    if (!providerType || isOAuthProvider) return false;
    if (requiresProviderUrl(providerType, catalogProviders) && (!url || !url.trim())) return false;
    if (!isEditing && !apiKey) return false;
    return true;
  }, [providerType, isOAuthProvider, catalogProviders, url, isEditing, apiKey]);

  return (
    <Dialog.Root
      open={open}
      onOpenChange={handleOpenChange}
    >
      <Dialog.Content
        maxWidth="500px"
        className="settings-background-panel"
        onInteractOutside={(event) => {
          if (event.target instanceof Element && event.target.closest("[data-sonner-toaster]")) {
            event.preventDefault();
          }
        }}
        onOpenAutoFocus={(event) => {
          if (window.innerWidth < 768) event.preventDefault();
        }}
      >
        <Dialog.Title>
          {isEditing ? t("connections.editConnection") : t("connections.createConnection")}
        </Dialog.Title>

        <form onSubmit={handleSubmit(onFormSubmit)}>
          <Flex
            direction="column"
            gap="4"
            mt="4"
          >
            {/* 第一行：目录图标和基本信息 */}
            <Flex
              gap="3"
              align="center"
            >
              <Box
                style={{
                  width: 80,
                  height: 80,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  borderRadius: "var(--radius-2)",
                  background: "var(--gray-a3)",
                }}
              >
                {providerIconPath ? (
                  <ProviderIcon
                    iconPath={providerIconPath}
                    size={40}
                  />
                ) : isCustomProviderType(providerType) || isOAuthProvider ? (
                  <Component
                    size={40}
                    aria-hidden="true"
                  />
                ) : null}
              </Box>

              {/* 右侧：备注名称和提供商类型 */}
              <Flex
                direction="column"
                gap="3"
                style={{ flex: 1 }}
              >
                {/* 备注名称 */}
                {!isOAuthProvider && (
                  <Flex
                    direction="column"
                    gap="2"
                  >
                    <Text
                      size="2"
                      weight="medium"
                      color="gray"
                    >
                      {t("connections.name")}
                    </Text>
                    <Controller
                      name="name"
                      control={control}
                      render={({ field }) => (
                        <TextField.Root
                          {...field}
                          placeholder={t("connections.namePlaceholder")}
                          disabled={isAgentSettingsLocked}
                        />
                      )}
                    />
                  </Flex>
                )}

                {/* 提供商类型 */}
                <Flex
                  direction="column"
                  gap="2"
                >
                  <Text
                    size="2"
                    weight="medium"
                    color="gray"
                  >
                    {t("connections.providerType")}{" "}
                    <Text
                      color="red"
                      style={{ display: "inline" }}
                    >
                      *
                    </Text>
                  </Text>
                  <Controller
                    name="providerType"
                    control={control}
                    render={({ field }) => (
                      <ProviderIdSelect
                        value={field.value}
                        onChange={field.onChange}
                        providers={catalogProviders ?? []}
                        placeholder={t("connections.providerTypePlaceholder")}
                        disabled={isAgentSettingsLocked || isEditing || isOAuthAuthenticating}
                      />
                    )}
                  />
                  {errors.providerType && (
                    <Text
                      size="1"
                      color="red"
                    >
                      {t(`connections.${errors.providerType.message}`)}
                    </Text>
                  )}
                  {!isEditing && isCatalogLoading && (
                    <Text
                      size="1"
                      color="gray"
                    >
                      {t("connections.catalogLoading")}
                    </Text>
                  )}
                </Flex>
              </Flex>
            </Flex>

            {isOAuthProvider && oauthContent}

            {requiresProviderUrl(providerType, catalogProviders) && (
              <Flex
                direction="column"
                gap="2"
              >
                <Text
                  size="2"
                  weight="medium"
                  color="gray"
                >
                  {t("connections.url")}{" "}
                  <Text
                    color="red"
                    style={{ display: "inline" }}
                  >
                    *
                  </Text>
                </Text>
                <Controller
                  name="url"
                  control={control}
                  render={({ field }) => (
                    <TextField.Root
                      {...field}
                      placeholder={t("connections.urlPlaceholder")}
                      disabled={isAgentSettingsLocked}
                    />
                  )}
                />
                {errors.url && (
                  <Text
                    size="1"
                    color="red"
                  >
                    {t(`connections.${errors.url.message}`)}
                  </Text>
                )}
              </Flex>
            )}

            {/* API Key */}
            {!isOAuthProvider && (
              <Flex
                direction="column"
                gap="2"
              >
                <Text
                  size="2"
                  weight="medium"
                  color="gray"
                >
                  {t("connections.apiKey")}
                  {!isEditing && (
                    <Text
                      color="red"
                      style={{ display: "inline" }}
                    >
                      {" "}
                      *
                    </Text>
                  )}
                </Text>
                {isEditing ? (
                  <Box>
                    <TextField.Root
                      value={apiKey || ""}
                      onChange={(e) => {
                        const form = getValues();
                        reset({
                          ...form,
                          apiKey: e.target.value,
                        });
                      }}
                      type="password"
                      placeholder={
                        apiKey ? t("connections.apiKeyPlaceholderEdit") : "••••••••••••••••"
                      }
                      disabled={isAgentSettingsLocked}
                    />
                    <Text
                      size="1"
                      color="gray"
                      mt="1"
                    >
                      {t("connections.apiKeyEditHint")}
                    </Text>
                  </Box>
                ) : (
                  <Controller
                    name="apiKey"
                    control={control}
                    render={({ field }) => (
                      <TextField.Root
                        {...field}
                        type="password"
                        placeholder={t("connections.apiKeyPlaceholder")}
                        disabled={isAgentSettingsLocked}
                      />
                    )}
                  />
                )}
                {errors.apiKey && (
                  <Text
                    size="1"
                    color="red"
                  >
                    {t(`connections.${errors.apiKey.message}`)}
                  </Text>
                )}
              </Flex>
            )}

            {isCustomProviderType(providerType) && (
              <Flex
                direction="column"
                gap="2"
              >
                <Flex
                  align="center"
                  justify="between"
                >
                  <Text
                    size="2"
                    weight="medium"
                    color="gray"
                  >
                    {t("connections.customHeaders")}
                  </Text>
                  <Button
                    type="button"
                    variant="ghost"
                    size="2"
                    className="connection-form-dialog__header-action"
                    aria-label={t("connections.addCustomHeader")}
                    onClick={() => append({ key: "", value: "" })}
                    disabled={isAgentSettingsLocked}
                  >
                    <Plus size={16} />
                  </Button>
                </Flex>
                <Box className="connection-form-dialog__headers-list">
                  <Flex
                    direction="column"
                    gap="2"
                  >
                    {customHeaderFields.map((field, index) => (
                      <Flex
                        key={field.id}
                        className="connection-form-dialog__header-row"
                        align="center"
                        gap="2"
                      >
                        <Controller
                          name={`customHeaders.${index}.key`}
                          control={control}
                          render={({ field: inputField }) => (
                            <TextField.Root
                              {...inputField}
                              className="connection-form-dialog__header-input"
                              placeholder={t("connections.customHeaderKeyPlaceholder")}
                              disabled={isAgentSettingsLocked}
                            />
                          )}
                        />
                        <Controller
                          name={`customHeaders.${index}.value`}
                          control={control}
                          render={({ field: inputField }) => (
                            <TextField.Root
                              {...inputField}
                              className="connection-form-dialog__header-input"
                              placeholder={t("connections.customHeaderValuePlaceholder")}
                              disabled={isAgentSettingsLocked}
                            />
                          )}
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="2"
                          className="connection-form-dialog__header-action connection-form-dialog__header-action--delete"
                          aria-label={t("connections.removeCustomHeader")}
                          onClick={() => remove(index)}
                          disabled={isAgentSettingsLocked}
                        >
                          <Trash2 size={16} />
                        </Button>
                      </Flex>
                    ))}
                  </Flex>
                </Box>
              </Flex>
            )}

            {/* 操作按钮 */}
            <Flex
              gap="3"
              mt="2"
              justify={isOAuthProvider ? "end" : "between"}
            >
              {!isOAuthProvider && (
                <Button
                  type="button"
                  variant="soft"
                  onClick={handleValidate}
                  disabled={
                    isAgentSettingsLocked || !canValidate || validationStatus === "validating"
                  }
                  style={{
                    backgroundColor:
                      validationStatus === "success"
                        ? "var(--green-a3)"
                        : validationStatus === "error"
                          ? "var(--red-a3)"
                          : undefined,
                    color:
                      validationStatus === "success"
                        ? "var(--green-11)"
                        : validationStatus === "error"
                          ? "var(--red-11)"
                          : undefined,
                  }}
                >
                  {validationStatus === "validating" ? <Spinner size={18} /> : null}
                  {validationStatus === "success" && <Check size={16} />}
                  {validationStatus === "error" && <X size={16} />}
                  {validationStatus === "validating"
                    ? t("connections.validating")
                    : validationStatus === "success"
                      ? t("connections.validateSuccess")
                      : validationStatus === "error"
                        ? t("connections.validateFailed")
                        : t("connections.validate")}
                </Button>
              )}

              <Flex gap="3">
                <Dialog.Close>
                  <Button
                    type="button"
                    variant="soft"
                    color="gray"
                    disabled={isSubmitting}
                  >
                    {t("common.cancel")}
                  </Button>
                </Dialog.Close>
                {!isOAuthProvider && (
                  <Button
                    type="submit"
                    disabled={
                      isAgentSettingsLocked || isSubmitting || (!isEditing && !apiKey?.trim())
                    }
                  >
                    {isSubmitting ? <Spinner size={18} /> : null}
                    {isEditing ? t("common.save") : t("common.create")}
                  </Button>
                )}
              </Flex>
            </Flex>
          </Flex>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}
