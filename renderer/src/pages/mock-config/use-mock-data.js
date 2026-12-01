import useResource from "../../hooks/use-resource";
import { parseJsonLossless } from "../../../../src/mock/json-lossless.js";

/**
 * mock-config 页面的数据层：按 service 读 OpenAPI routes + mock rules。
 * 通过 useResource 接管 fetch-on-mount + spec 路径/服务变化时 re-fetch。
 */
export default function useMockData({
  service,
  onToast,
  editingScene = null,
}) {
  const serviceId = service?.id;
  const { data, loading, reload } = useResource(async () => {
    const [routeResult, ruleResult] = await Promise.all([
      window.electronAPI.getMockRoutes(serviceId),
      editingScene
        ? window.electronAPI.getMockSceneRules(editingScene, serviceId)
        : window.electronAPI.getMockRules(serviceId),
    ]);
    if (!routeResult?.success) {
      onToast?.(`读取 OpenAPI 失败: ${routeResult?.error || "未知错误"}`, "error");
    }
    if (!ruleResult?.success) {
      onToast?.(`读取 mock rules 失败: ${ruleResult?.error || "未知错误"}`, "error");
    }

    return {
      routes: routeResult?.routes || [],
      rules: parseJsonLossless(ruleResult?.rulesJson || "[]"),
      rulesFile: ruleResult?.file || "",
    };
  }, [serviceId, service?.specPath, service?.serviceAddress, editingScene]);

  const routes = data?.routes || [];
  const rules = data?.rules || [];
  const rulesFile = data?.rulesFile || "";

  const saveRules = async (nextRules) => {
    const rulesJson = JSON.stringify(nextRules);
    const result = editingScene
      ? await window.electronAPI.saveMockSceneRules(editingScene, rulesJson, serviceId)
      : await window.electronAPI.saveMockRules(rulesJson, serviceId);
    if (!result?.success) {
      onToast?.(`保存失败: ${result?.error || "未知错误"}`, "error");
      return null;
    }
    await reload();
    return nextRules;
  };

  return { routes, rules, rulesFile, loading, load: reload, saveRules };
}
