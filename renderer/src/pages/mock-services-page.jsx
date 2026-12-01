import { useState } from "react";
import { useNavigate } from "react-router";
import PageShell from "../components/page-shell";
import Modal from "../components/modal";
import clsx from "../utils/clsx";
import {
  addMockServiceConfig,
  deleteMockServiceConfig,
  setDefaultMockService,
  useAppConfig,
} from "../stores/app-config-store";
import { selectMockService } from "../stores/mock-service-store";
import {
  refreshAllMockStatuses,
  startMock,
  stopMock,
} from "../stores/runner-store";
import * as statusStore from "../stores/status-store";
import { useRunningCount, useStatus } from "../stores/status-store";
import useConfirm from "../hooks/use-confirm";
import useModalNav from "../hooks/use-modal-nav";
import { mockLocalUrl } from "../utils/mock-url";
import { showToast } from "../utils/toast";
import {
  createMockServiceId,
  mockPaneId,
  nextAvailableMockPort,
} from "../../../src/mock/service-id.js";

const INPUT_CLS =
  "w-full bg-card border border-border rounded-md px-3 py-1.5 text-xs text-slate-900 placeholder-slate-400 outline-none focus:border-slate-500 transition-colors";

const STATUS_BADGE = {
  running: {
    label: "运行中",
    cls: "bg-emerald-50 text-emerald-700 border-emerald-200",
  },
  starting: {
    label: "启动中…",
    cls: "bg-amber-50 text-amber-700 border-amber-200",
  },
  error: {
    label: "出错",
    cls: "bg-red-50 text-red-700 border-red-200",
  },
  stopped: {
    label: "未启动",
    cls: "bg-slate-100 text-slate-500 border-slate-200",
  },
};

function normalizeMockHost(value) {
  const host = String(value || "").trim();
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function isValidMockHost(value) {
  const host = normalizeMockHost(value);
  if (!host) return true;
  if (/[\s/]/.test(host)) return false;
  return (host.match(/:/g) || []).length !== 1;
}

function CreateMockServiceModal({ baseService, existingServices, onClose }) {
  const suggestedPort = nextAvailableMockPort(
    existingServices,
    baseService ? Number(baseService.port || 3002) + 1 : 3002,
  );
  const [name, setName] = useState(
    baseService ? `${baseService.name} 副本` : "",
  );
  const [host, setHost] = useState(baseService?.host || "0.0.0.0");
  const [port, setPort] = useState(String(suggestedPort));
  const [specPath, setSpecPath] = useState(baseService?.specPath || "");
  const [swaggerServer, setSwaggerServer] = useState(
    baseService?.swaggerServer || "",
  );
  const [serviceAddress, setServiceAddress] = useState(
    baseService?.serviceAddress || "",
  );
  const [backendBaseUrl, setBackendBaseUrl] = useState(
    baseService?.backendBaseUrl || "",
  );
  const [mockAll, setMockAll] = useState(Boolean(baseService?.mockAll));
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const handleSelectDir = async () => {
    try {
      const selected = await window.electronAPI.selectDirectory();
      if (selected) setSpecPath(selected);
    } catch (err) {
      showToast(`选择目录失败: ${err.message}`, "error");
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("请填写服务名称");
      return;
    }
    if (!isValidMockHost(host)) {
      setError("Host 只填地址本身，不带协议和端口（如 0.0.0.0、127.0.0.1）");
      return;
    }
    const portNum = Number(port.trim());
    if (!/^\d+$/.test(port.trim()) || portNum <= 0 || portNum > 65535) {
      setError("端口必须是 1–65535 的整数");
      return;
    }
    const conflict = existingServices.find((s) => Number(s.port) === portNum);
    if (conflict) {
      setError(`端口 ${portNum} 已被服务「${conflict.name}」占用，请换一个端口`);
      return;
    }
    const trimmedSpec = specPath.trim();
    if (trimmedSpec && (!trimmedSpec.startsWith("/") || /\.(json|ya?ml)$/i.test(trimmedSpec))) {
      setError("OpenAPI JSON 目录必须是绝对路径目录（可留空稍后设置）");
      return;
    }

    setSubmitting(true);
    try {
      const id = createMockServiceId(existingServices);
      await addMockServiceConfig({
        id,
        name: trimmedName,
        host: normalizeMockHost(host) || "0.0.0.0",
        port: portNum,
        specPath: trimmedSpec,
        swaggerServer: swaggerServer.trim(),
        serviceAddress: serviceAddress.trim(),
        backendBaseUrl: backendBaseUrl.trim(),
        mockAll,
        vjToken: baseService?.vjToken || "",
      });
      selectMockService(id);
      showToast(`已创建 Mock 服务「${trimmedName}」`, "success");
      onClose();
    } catch (err) {
      setError(err?.message || String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      srOnly={false}
      title={baseService ? `复制配置新建服务（基于 ${baseService.name}）` : "新建 Mock 服务"}
      className="w-[540px] max-w-[calc(100vw-2rem)]"
    >
      <form onSubmit={handleSubmit} className="flex flex-col">
        <div className="p-5 flex flex-col gap-3.5 max-h-[72vh] overflow-y-auto">
          <div className="flex flex-col gap-1">
            <label className="text-xs font-medium text-slate-600">
              服务名称 <span className="text-red-500">*</span>
            </label>
            <input
              autoFocus
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：项目B - t3 环境"
              className={INPUT_CLS}
            />
          </div>

          <div className="grid grid-cols-[1fr_120px] gap-3">
            <div className="flex flex-col gap-1">
              <label className="text-xs font-medium text-slate-600">Mock Host</label>
              <input
                type="text"
                value={host}
                onChange={(e) => setHost(e.target.value)}
                placeholder="0.0.0.0"
                className={INPUT_CLS}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-xs font-medium text-slate-600">
                Mock Port <span className="text-red-500">*</span>
              </label>
              <input
                type="number"
                value={port}
                onChange={(e) => setPort(e.target.value)}
                placeholder="3003"
                className={INPUT_CLS}
              />
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <label className="text-xs font-medium text-slate-600">
              OpenAPI JSON 目录
              <span className="ml-1 text-slate-400 font-normal">(可稍后在服务设置中配置或生成)</span>
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                value={specPath}
                onChange={(e) => setSpecPath(e.target.value)}
                placeholder="/Users/yourname/specs/project-b"
                className={`flex-1 ${INPUT_CLS}`}
              />
              <button
                type="button"
                onClick={handleSelectDir}
                className="px-3 py-1.5 rounded-md border text-xs font-medium bg-white text-slate-700 border-slate-200 hover:bg-slate-50 cursor-pointer shrink-0"
              >
                选择目录
              </button>
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <label className="text-xs font-medium text-slate-600">
              Swagger 源服务器地址
              <span className="ml-1 text-slate-400 font-normal">(可选)</span>
            </label>
            <input
              type="text"
              value={swaggerServer}
              onChange={(e) => setSwaggerServer(e.target.value)}
              placeholder="http://your-swagger-server/t3"
              className={INPUT_CLS}
            />
          </div>

          <div className="flex flex-col gap-1">
            <label className="text-xs font-medium text-slate-600">
              服务路由前缀
              <span className="ml-1 text-slate-400 font-normal">(可选，如 /vjh、/vjk)</span>
            </label>
            <input
              type="text"
              value={serviceAddress}
              onChange={(e) => setServiceAddress(e.target.value)}
              placeholder="留空自动读取 OpenAPI 默认前缀"
              className={INPUT_CLS}
            />
          </div>

          <div className="flex flex-col gap-1">
            <label className="text-xs font-medium text-slate-600">
              后端代理地址
              <span className="ml-1 text-slate-400 font-normal">(未命中规则时透传)</span>
            </label>
            <input
              type="text"
              value={backendBaseUrl}
              onChange={(e) => setBackendBaseUrl(e.target.value)}
              placeholder="https://your-backend-host/t3"
              className={INPUT_CLS}
            />
            <label className="mt-1 inline-flex items-center gap-2 text-xs text-slate-600 cursor-pointer">
              <input
                type="checkbox"
                checked={mockAll}
                onChange={(e) => setMockAll(e.target.checked)}
                className="accent-sky-600"
              />
              全部接口使用 mock，不 fallback 到后端
            </label>
          </div>

          {error && (
            <div className="px-3 py-2 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
              {error}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 px-5 py-3.5 border-t border-border bg-slate-50/50">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 rounded-md border text-xs font-medium bg-white text-slate-600 border-slate-200 hover:bg-slate-50 cursor-pointer"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="px-3.5 py-1.5 rounded-md text-xs font-semibold bg-sky-600 text-white hover:bg-sky-700 disabled:opacity-50 cursor-pointer"
          >
            {submitting ? "创建中…" : "创建服务"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function MockServiceCard({
  service,
  isDefault,
  canDelete,
  onClone,
  onDelete,
  onSetDefault,
}) {
  const navigate = useNavigate();
  const openModal = useModalNav();
  const paneId = mockPaneId(service.id);
  const status = useStatus(paneId);
  const isActive = status === "running" || status === "starting";
  const badge = STATUS_BADGE[status] || STATUS_BADGE.stopped;
  const localUrl = mockLocalUrl(service.host, service.port);

  const handleToggle = () => {
    if (isActive) stopMock(service.id);
    else startMock(service.id);
  };

  const handleCopyUrl = async () => {
    try {
      await navigator.clipboard.writeText(localUrl);
      showToast(`已复制地址 ${localUrl}`, "success");
    } catch {
      showToast("复制失败", "error");
    }
  };

  const jumpTo = (path) => {
    selectMockService(service.id);
    navigate(path);
  };

  return (
    <div
      className={clsx(
        "bg-white border rounded-xl shadow-2xs flex flex-col transition-colors",
        status === "running"
          ? "border-emerald-300/80"
          : status === "error"
            ? "border-red-300/80"
            : "border-slate-200/90",
      )}
    >
      {/* 卡片头部 */}
      <div className="px-4 py-3.5 border-b border-slate-100 flex items-center gap-2.5">
        <span className={`status-dot shrink-0 ${status || "stopped"}`} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-slate-900 truncate">
              {service.name}
            </span>
            {isDefault && (
              <span className="px-1.5 py-px rounded text-[10px] font-medium bg-sky-50 text-sky-700 border border-sky-200 shrink-0">
                默认
              </span>
            )}
            <span
              className={clsx(
                "px-1.5 py-px rounded text-[10px] font-medium border shrink-0",
                badge.cls,
              )}
            >
              {badge.label}
            </span>
          </div>
          <div className="mt-1 flex items-center gap-2 text-[11px] text-slate-500 font-mono">
            <button
              type="button"
              onClick={handleCopyUrl}
              title="点击复制本机访问地址"
              className="hover:text-sky-600 hover:underline cursor-pointer truncate"
            >
              {localUrl}
            </button>
            <span className="text-slate-300">·</span>
            <span className="text-slate-400 truncate" title={`服务 ID: ${service.id}`}>
              {service.id}
            </span>
          </div>
        </div>

        <button
          type="button"
          onClick={handleToggle}
          disabled={status === "starting"}
          className={clsx(
            "px-3 py-1.5 rounded-lg border text-xs font-semibold cursor-pointer transition-colors shrink-0 flex items-center gap-1.5 disabled:opacity-60 disabled:cursor-wait",
            isActive
              ? "bg-red-50 text-red-700 border-red-200 hover:bg-red-100"
              : "bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100",
          )}
        >
          {status === "starting" ? (
            <span>启动中…</span>
          ) : isActive ? (
            <>
              <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 24 24">
                <rect x="5" y="5" width="14" height="14" rx="2" />
              </svg>
              <span>停止</span>
            </>
          ) : (
            <>
              <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 24 24">
                <path d="M5.25 5.653c0-.856.917-1.398 1.667-.986l11.54 6.347a1.125 1.125 0 0 1 0 1.972l-11.54 6.347a1.125 1.125 0 0 1-1.667-.986V5.653Z" />
              </svg>
              <span>启动</span>
            </>
          )}
        </button>
      </div>

      {/* 配置摘要 */}
      <div className="px-4 py-3 flex flex-col gap-1.5 text-xs">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-slate-400 w-16 shrink-0">后端代理</span>
          {service.mockAll ? (
            <span className="px-1.5 py-px rounded bg-violet-50 text-violet-700 border border-violet-200 text-[11px]">
              全量 Mock（不回源）
            </span>
          ) : (
            <span
              className="text-slate-700 font-mono text-[11px] truncate"
              title={service.backendBaseUrl || ""}
            >
              {service.backendBaseUrl || <span className="text-slate-400 font-sans">未配置</span>}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-slate-400 w-16 shrink-0">路由前缀</span>
          <span className="text-slate-700 font-mono text-[11px] truncate">
            {service.serviceAddress || <span className="text-slate-400 font-sans">自动（读取 OpenAPI）</span>}
          </span>
        </div>
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-slate-400 w-16 shrink-0">Spec 目录</span>
          <span
            className="text-slate-700 font-mono text-[11px] truncate"
            title={service.specPath || ""}
          >
            {service.specPath || <span className="text-amber-600 font-sans">未配置（启动前请先设置）</span>}
          </span>
        </div>
      </div>

      {/* 卡片底部操作 */}
      <div className="px-3 py-2.5 border-t border-slate-100 bg-slate-50/50 rounded-b-xl flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => jumpTo("/mock-config")}
            className="px-2.5 py-1 rounded-md border text-[11px] font-medium bg-white text-slate-700 border-slate-200 hover:bg-slate-50 hover:text-sky-700 cursor-pointer transition-colors"
          >
            规则配置
          </button>
          <button
            type="button"
            onClick={() => jumpTo("/mock-history")}
            className="px-2.5 py-1 rounded-md border text-[11px] font-medium bg-white text-slate-700 border-slate-200 hover:bg-slate-50 hover:text-sky-700 cursor-pointer transition-colors"
          >
            请求历史
          </button>
          <button
            type="button"
            onClick={() => openModal(`/mock-service/${service.id}`)}
            className="px-2.5 py-1 rounded-md border text-[11px] font-medium bg-white text-slate-700 border-slate-200 hover:bg-slate-50 hover:text-sky-700 cursor-pointer transition-colors"
          >
            运行日志
          </button>
          <button
            type="button"
            onClick={() => jumpTo("/settings")}
            className="px-2.5 py-1 rounded-md border text-[11px] font-medium bg-white text-slate-700 border-slate-200 hover:bg-slate-50 hover:text-sky-700 cursor-pointer transition-colors"
          >
            服务设置
          </button>
        </div>

        <div className="flex items-center gap-1">
          {!isDefault && (
            <button
              type="button"
              onClick={() => onSetDefault(service)}
              title="设为 CLI 不指定 --service 时的默认服务"
              className="px-2 py-1 rounded text-[11px] text-slate-500 hover:text-sky-700 hover:bg-sky-50 cursor-pointer transition-colors"
            >
              设为默认
            </button>
          )}
          <button
            type="button"
            onClick={() => onClone(service)}
            title="复制此服务配置创建新服务"
            className="px-2 py-1 rounded text-[11px] text-slate-500 hover:text-slate-800 hover:bg-slate-200/60 cursor-pointer transition-colors"
          >
            复制
          </button>
          <button
            type="button"
            disabled={!canDelete}
            onClick={() => onDelete(service)}
            title={canDelete ? "删除此 Mock 服务及其独立规则/场景" : "至少需保留一个 Mock 服务"}
            className="px-2 py-1 rounded text-[11px] text-slate-400 hover:text-red-600 hover:bg-red-50 disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition-colors"
          >
            删除
          </button>
        </div>
      </div>
    </div>
  );
}

export default function MockServicesPage() {
  const appConfig = useAppConfig();
  const { confirm, confirmDialog } = useConfirm();
  const services = appConfig.mockServices || [];
  const defaultId = appConfig.defaultMockServiceId;
  const paneIds = services.map((s) => mockPaneId(s.id));
  const runningCount = useRunningCount(paneIds);

  // { key, baseService }：关闭时置 null 卸载弹框，表单状态自然清空
  const [createDraft, setCreateDraft] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [stoppingAll, setStoppingAll] = useState(false);

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await refreshAllMockStatuses();
    } finally {
      setRefreshing(false);
    }
  };

  const handleStopAll = async () => {
    if (stoppingAll) return;
    const runningServices = services.filter(
      (s) => statusStore.get(mockPaneId(s.id)) === "running",
    );
    if (!runningServices.length) return;
    setStoppingAll(true);
    try {
      await Promise.allSettled(runningServices.map((s) => stopMock(s.id)));
    } finally {
      setStoppingAll(false);
    }
  };

  const handleSetDefault = async (service) => {
    try {
      await setDefaultMockService(service.id);
      showToast(`已将「${service.name}」设为默认服务`, "success");
    } catch (err) {
      showToast(`设置失败: ${err?.message || String(err)}`, "error");
    }
  };

  const handleDelete = async (service) => {
    const ok = await confirm({
      title: `删除 Mock 服务「${service.name}」`,
      message:
        `将停止该服务（若正在运行）并移除其独立配置、规则与场景数据。\n` +
        `OpenAPI spec 目录本身不会被删除。\n\n确认删除吗？`,
      confirmText: "删除",
      danger: true,
    });
    if (!ok) return;
    try {
      await deleteMockServiceConfig(service.id);
      showToast(`已删除 Mock 服务「${service.name}」`, "success");
    } catch (err) {
      showToast(`删除失败: ${err?.message || String(err)}`, "error");
    }
  };

  return (
    <PageShell
      title="Mock 服务列表"
      subtitle="同时运行多个独立 Mock 服务，各服务独享端口、代理后端、OpenAPI、规则与场景"
      noCard={true}
      actions={
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleRefresh}
            disabled={refreshing}
            className="px-3 py-1.5 rounded-lg border text-xs font-medium bg-white text-slate-700 border-slate-200 hover:bg-slate-50 cursor-pointer disabled:opacity-50 flex items-center gap-1.5 shadow-2xs"
            title="重新检查所有 Mock 服务的后台进程（命令行启动的也会接上）"
          >
            <svg
              className={clsx("w-3.5 h-3.5 text-slate-400", refreshing && "animate-spin")}
              fill="none"
              viewBox="0 0 24 24"
              strokeWidth={1.5}
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182m0-4.991v4.99"
              />
            </svg>
            <span>刷新状态</span>
          </button>
          <button
            type="button"
            onClick={() => setCreateDraft({ key: Date.now(), baseService: null })}
            className="px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer transition-all bg-sky-600 text-white hover:bg-sky-700 shadow-xs flex items-center gap-1.5"
          >
            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
            </svg>
            <span>新建 Mock 服务</span>
          </button>
        </div>
      }
    >
      {/* 顶部概览栏 */}
      <div className="flex items-center justify-between mb-3 px-1">
        <div className="flex items-center gap-3 text-xs text-slate-500">
          <span>
            共 <strong className="text-slate-800 font-semibold">{services.length}</strong> 个服务
          </span>
          <span className="text-slate-300">·</span>
          <span>
            <strong className="text-emerald-700 font-semibold">{runningCount}</strong> 个运行中
          </span>
        </div>
        {runningCount > 0 && (
          <button
            type="button"
            onClick={handleStopAll}
            disabled={stoppingAll}
            className="px-2.5 py-1 rounded-md border text-[11px] font-medium bg-red-50 text-red-700 border-red-200 hover:bg-red-100 disabled:opacity-50 disabled:cursor-wait cursor-pointer transition-colors"
          >
            {stoppingAll ? "停止中…" : "全部停止"}
          </button>
        )}
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        {services.map((service) => (
          <MockServiceCard
            key={service.id}
            service={service}
            isDefault={service.id === defaultId}
            canDelete={services.length > 1}
            onClone={(svc) => setCreateDraft({ key: Date.now(), baseService: svc })}
            onDelete={handleDelete}
            onSetDefault={handleSetDefault}
          />
        ))}
      </div>

      {createDraft && (
        <CreateMockServiceModal
          key={createDraft.key}
          baseService={createDraft.baseService}
          existingServices={services}
          onClose={() => setCreateDraft(null)}
        />
      )}
      {confirmDialog}
    </PageShell>
  );
}
