import { resolve } from 'node:path';
import { renderConfigDiagnostics } from '../chat/configWarningText.js';
import { loadConfig, resolveModelEntry, type ConfigLoadDiagnostics, type StepCodeConfig } from '../config/config.js';
import { collectConfigWarnings } from '../config/diagnostics.js';
import { setLocale } from '../i18n.js';
import type { ChatProvider } from '../provider/types.js';
import { SessionStore } from '../session/store.js';
import { GoalStore } from '../agent/goal/store.js';
import { configureLogger } from '../utils/logger.js';
import { resolveStartupMode } from '../agent/permission/mode.js';
import { isWorkMode } from '../agent/systemPrompt.js';
import { acpThinkingEfforts, startAcpServer } from './server.js';

export async function runAcp(options: {
  cwd?: string;
  mode?: string;
  model?: string;
  provider?: string;
  yolo?: boolean;
  auto?: boolean;
  acpManual?: boolean;
  skills?: boolean;
}, protocol: 'acp' | 'native' = 'acp'): Promise<void> {
  if (options.acpManual && (options.yolo || options.auto)) {
    throw new Error('--acp-manual cannot be combined with --auto or --yolo');
  }
  if (options.yolo && options.auto) {
    throw new Error('错误：--yolo 与 --auto 不能同时使用（请只选一个权限模式）。');
  }
  configureLogger({ mode: 'headless' });
  const cwd = options.cwd !== undefined ? resolve(options.cwd) : process.cwd();
  const { model, provider: providerName } = options;
  let diagnostics: ConfigLoadDiagnostics | undefined;
  const baseConfig = loadConfig(cwd, { model, provider: providerName, resolveModelAlias: false }, (result) => { diagnostics = result; });
  const config = resolveModelEntry(baseConfig, baseConfig.model) ?? baseConfig;
  const models = new Map<string, { config: StepCodeConfig; displayName: string }>();
  for (const [alias, entry] of Object.entries(baseConfig.models ?? {})) {
    try {
      const resolved = resolveModelEntry(baseConfig, alias);
      if (!resolved) continue;
      const id = entry.acpDeepShortcut || entry.provider || entry.baseUrl || entry.apiKey || entry.apiKeyEnv ? alias : resolved.model;
      models.set(id, { config: resolved, displayName: entry.displayName ?? alias });
    } catch {
      // Invalid channel/credential combinations must not appear as selectable models.
    }
  }
  // The host can select a shortcut through its regular model picker.
  // Only the alias changes. The provider still receives the resolved upstream ID.
  for (const [alias, entry] of Object.entries(baseConfig.models ?? {})) {
    if (!entry.acpDeepShortcut) continue;
    const item = models.get(alias);
    if (!item) continue;
    const id = alias + '--xcode-deep';
    if (models.has(id) || baseConfig.models?.[id]) throw new Error('Duplicate ACP shortcut: ' + id);
    models.set(id, {
      config: { ...item.config, acpPresetDepth: 'high' },
      displayName: item.displayName + ' · 深入工作',
    });
  }
  const defaultModel = models.has(baseConfig.model) ? baseConfig.model : config.model;
  if (!models.has(defaultModel)) models.set(defaultModel, { config, displayName: defaultModel });
  const defaultSelection = models.get(defaultModel)!.config;
  const resolveModel = (id?: string): StepCodeConfig => {
    if (!id || id === defaultModel) return defaultSelection;
    const configured = models.get(id);
    if (configured) return configured.config;
    if (id.endsWith('--xcode-deep')) throw new Error('ACP shortcut is no longer configured: ' + id);
    if (id === defaultSelection.model) return defaultSelection;
    throw new Error('原模型已不可用，未发送历史消息。请恢复原渠道配置，或新建会话。');
  };
  setLocale(config.language ?? 'zh');
  if (diagnostics) {
    const warning = renderConfigDiagnostics(collectConfigWarnings(diagnostics.rawToml), diagnostics.ignoredBadFile);
    if (warning) process.stderr.write(warning + '\n');
  }

  if (process.env.HTTPS_PROXY === undefined && config.proxy !== undefined) {
    process.env.HTTPS_PROXY = config.proxy;
  }
  process.env.NODE_USE_ENV_PROXY ??= '1';
  let proxyReady: Promise<void> | undefined;
  const configureProxy = () => (proxyReady ??= import('../utils/proxy.js').then(({ configureProxyFromEnv }) => configureProxyFromEnv()));
  const providers = new WeakMap<StepCodeConfig, Promise<ChatProvider>>();
  const provider = (selected: StepCodeConfig) => {
    let ready = providers.get(selected);
    if (!ready) {
      ready = configureProxy()
        .then(() => import('../provider/factory.js'))
        .then(({ createProvider }) => createProvider(selected));
      providers.set(selected, ready);
    }
    return ready;
  };

  const loadRuntime = async () => {
    await configureProxy();
    const [{ composeAcpRuntime }, { setDisabledTools }, { configureWebResultCache }] = await Promise.all([
      import('./compose.js'),
      import('../tools/index.js'),
      import('../tools/webCache.js'),
    ]);
    if (config.disabledTools) setDisabledTools(config.disabledTools);
    configureWebResultCache(config);
    return composeAcpRuntime(config, cwd, options.skills);
  };

  const sessionDir = process.env.STEP_CODE_ACP_SESSION_DIR?.trim();
  const store = new SessionStore(sessionDir || undefined);
  // CLI flag 压过 config.toml 的 permission_mode；ACP 侧据此决定是否发权限请求。
  // 之前 --yolo/--auto 只做互斥校验、未传给 server，导致 ACP 下必须逐次人工审批。
  const permissionMode = resolveStartupMode({
    flag: options.acpManual ? 'manual' : options.yolo ? 'yolo' : options.auto ? 'auto' : undefined,
    config: baseConfig.permissionMode,
  });
  if (options.mode !== undefined && !isWorkMode(options.mode)) {
    throw new Error('Invalid --mode (expected code, writing, or general)');
  }
  const legacy = process.env.STEP_CODE_PROFILE;
  const mode = options.mode ?? (legacy === 'writing' ? 'writing'
    : legacy === 'general' ? 'general'
    : legacy === 'coding' || legacy === 'code' ? 'code' : baseConfig.workMode);
  const profile = mode === 'writing' ? 'writing' : mode === 'general' ? 'general' : 'coding';
  await startAcpServer({
    protocol, config, cwd, provider, model: defaultModel, providerName, loadRuntime, resolveModel,
    permissionMode, profile,
    modelOptions: [...models].map(([id, item]) => ({
      id, displayName: item.displayName, isDefault: id === defaultModel, ...acpThinkingEfforts(item.config),
    })),
    store,
    goalStore: new GoalStore(store.goalsDir()),
    sessionStorageIsolated: Boolean(sessionDir),
  });
}
