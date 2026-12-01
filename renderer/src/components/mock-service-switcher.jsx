import { useAppConfig } from "../stores/app-config-store";
import { selectMockService, useActiveMockService } from "../stores/mock-service-store";
import { useStatus } from "../stores/status-store";
import { mockPaneId } from "../../../src/mock/service-id.js";

/**
 * 顶部服务切换器：供「规则配置」「请求历史」「服务设置」页共用。
 * 展示当前服务运行状态灯 + 下拉切换任意 Mock 服务（值单一来源：appConfig.mockServices）。
 */
export default function MockServiceSwitcher({ className = "" }) {
  const appConfig = useAppConfig();
  const activeService = useActiveMockService();
  const services = appConfig.mockServices || [];
  const paneId = mockPaneId(activeService?.id);
  const status = useStatus(paneId);

  if (!activeService) return null;

  return (
    <div
      className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-lg bg-slate-100/80 border border-slate-200/80 shadow-2xs ${className}`}
      title="切换当前操作的 Mock 服务"
    >
      <span className={`status-dot shrink-0 ${status || "stopped"}`} />
      <select
        aria-label="选择 Mock 服务"
        value={activeService.id}
        onChange={(e) => selectMockService(e.target.value)}
        className="bg-transparent text-xs font-medium text-slate-700 outline-none cursor-pointer max-w-[200px] truncate pr-1"
      >
        {services.map((svc) => (
          <option key={svc.id} value={svc.id}>
            {svc.name} (:{svc.port})
          </option>
        ))}
      </select>
    </div>
  );
}
