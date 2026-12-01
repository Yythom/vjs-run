import { useParams } from "react-router";
import LogWindowWrapper from "../components/log-window-wrapper";
import DetailPanel from "./detail-panel";
import { useAppConfig, useAppConfigLoaded } from "../stores/app-config-store";
import { useActiveMockService } from "../stores/mock-service-store";
import { startMock, stopMock } from "../stores/runner-store";
import { useStatus } from "../stores/status-store";
import * as logStore from "../stores/log-store";
import { mockLocalUrl } from "../utils/mock-url";
import { mockPaneId } from "../../../src/mock/service-id.js";

const MOCK_STATUS_LABELS = {
  running: "运行中",
  starting: "启动中…",
  error: "出错",
  stopped: "未启动",
};

export default function MockServiceDetail() {
  const { serviceId } = useParams();
  const appConfig = useAppConfig();
  const configLoaded = useAppConfigLoaded();
  const activeService = useActiveMockService();
  const effectiveId = serviceId || activeService?.id;
  // 副窗口刚打开、appConfig 尚未加载完时，优先按 URL 里的 serviceId 定位 paneId，
  // 避免首帧误回退到默认服务拉错日志与状态
  const matchedService = serviceId
    ? (appConfig.mockServices || []).find((s) => s.id === serviceId) || null
    : activeService;
  const isDeleted = Boolean(serviceId && configLoaded && !matchedService);

  const paneId = mockPaneId(effectiveId);
  const status = useStatus(paneId);
  const route = effectiveId ? `/mock-service/${effectiveId}` : "/mock-service";

  const detail = {
    name: matchedService?.name || (isDeleted ? `${effectiveId}（已删除）` : effectiveId) || "Swagger Mock 服务",
    filter: matchedService?.specPath || "—",
    logTitle: matchedService
      ? `${matchedService.name} — ${mockLocalUrl(matchedService.host, matchedService.port)}`
      : `${effectiveId || "swagger-mock"}`,
    status,
    label: MOCK_STATUS_LABELS[status] || MOCK_STATUS_LABELS.stopped,
    badgeClass: status === "running" ? "mock-running" : status,
  };

  return (
    <LogWindowWrapper title={`${detail.name} 日志`} route={route}>
      {({ isModal, handleClose, handleOpenWindow }) => {
        const extraActions = isModal ? (
          <button
            type="button"
            onClick={handleOpenWindow}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-xs font-medium cursor-pointer transition-all bg-white text-slate-700 border-slate-200 hover:bg-slate-50 hover:text-slate-900 shadow-2xs"
            title="在新窗口中独立打开 Mock 日志控制台"
          >
            <svg className="w-3.5 h-3.5 text-slate-400" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" d="M13.5 6H5.25A2.25 2.25 0 0 0 3 8.25v10.5A2.25 2.25 0 0 0 5.25 21h10.5A2.25 2.25 0 0 0 18 18.75V10.5m-10.5 6L21 3m0 0h-5.25M21 3v5.25" />
            </svg>
            <span>新开窗口</span>
          </button>
        ) : (
          <button
            type="button"
            onClick={handleClose}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-xs font-medium cursor-pointer transition-all bg-white text-slate-600 border-slate-200 hover:bg-slate-50 hover:text-slate-800 shadow-2xs"
            title="关闭当前日志窗口"
          >
            <svg className="w-3.5 h-3.5 text-slate-400" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
            </svg>
            <span>关闭</span>
          </button>
        );

        return (
          <DetailPanel
            paneKey={paneId}
            detail={detail}
            isModal={isModal}
            primaryAction={
              status === "starting"
                ? {
                    label: "启动中…",
                    variant: "stop",
                    disabled: true,
                    onClick: () => {},
                  }
                : status === "running"
                  ? {
                      label: "停止 mock",
                      variant: "stop",
                      onClick: () => stopMock(effectiveId),
                    }
                  : {
                      label: "启动 mock",
                      variant: "mock-start",
                      disabled: isDeleted,
                      onClick: () => startMock(effectiveId),
                    }
            }
            onClearLog={() => logStore.clear(paneId)}
            extraActions={extraActions}
          />
        );
      }}
    </LogWindowWrapper>
  );
}
