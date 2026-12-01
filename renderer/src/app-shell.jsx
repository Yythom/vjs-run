import { Suspense, lazy, useEffect } from "react";
import { createPortal } from "react-dom";
import { Route, Routes, useLocation } from "react-router";
import { Toaster } from "sonner";
import TitleBar from "./components/title-bar";
import Sidebar from "./pages/sidebar";
import ProjectDashboard from "./pages/project-dashboard";

// ─── 按需 chunk ────────────────────────────────────────────────────────────────
// TitleBar / Sidebar / ProjectDashboard（默认首页）走主 chunk（首屏必需）。
// 其它 page / modal 全部走 lazy：xterm 随日志控制台进副 chunk，
// CodeMirror / react-virtual 随 mock 配置页进副 chunk，各 modal 各自一个 chunk。
const loadProjectConsole = () => import("./pages/project-console");
const loadRepoEditorModal = () => import("./modals/repo-editor-modal");
const loadCleanModal = () => import("./modals/clean-modal");
const ProjectConsole = lazy(loadProjectConsole);
const MockServicesPage = lazy(() => import("./pages/mock-services-page"));
const MockServiceDetail = lazy(() => import("./pages/mock-service-detail"));
const MockConfigPage = lazy(() => import("./pages/mock-config/mock-config-page"));
const MockHistoryPage = lazy(() => import("./pages/mock-history"));
const SwaggerConvertPage = lazy(() => import("./pages/swagger-convert-page"));
const SettingsPage = lazy(() => import("./pages/settings-page"));
const EnvCheckPage = lazy(() => import("./pages/env-check-page"));
const PortCheckerPage = lazy(() => import("./pages/port-checker-page"));
const CleanupPage = lazy(() => import("./pages/cleanup-page"));
const CodecPage = lazy(() => import("./pages/codec-page"));
const RangeTestListPage = lazy(() => import("./pages/range-test/range-test-list-page"));
const RunDetailPage = lazy(() => import("./pages/range-test/run-detail-page"));
const NewRunModal = lazy(() => import("./pages/range-test/new-run-modal"));
const RepoEditorModal = lazy(loadRepoEditorModal);
const CleanModal = lazy(loadCleanModal);

/**
 * 主区域路由（layout 之下的右侧面板）。
 * 当通过 useModalNav 打开 modal 时，主区域会渲染 backgroundLocation 对应的页面，
 * modal 在上层 overlay。
 */
function MainRoutes() {
  const location = useLocation();
  const backgroundLocation = location.state?.backgroundLocation;

  return (
    <Routes location={backgroundLocation || location}>
      <Route index element={<ProjectDashboard />} />
      <Route path="/mock-services" element={<MockServicesPage />} />
      <Route path="/mock-config" element={<MockConfigPage />} />
      <Route path="/mock-history" element={<MockHistoryPage />} />
      <Route path="/swagger-convert" element={<SwaggerConvertPage />} />

      {/* 改动测试台 */}
      <Route path="/range-test" element={<RangeTestListPage />} />
      <Route path="/range-test/run" element={<RunDetailPage />} />

      {/* 工具与配置页 */}
      <Route path="/settings" element={<SettingsPage />} />
      <Route path="/env-check" element={<EnvCheckPage />} />
      <Route path="/port-checker" element={<PortCheckerPage />} />
      <Route path="/cleanup" element={<CleanupPage />} />
      <Route path="/codec" element={<CodecPage />} />

      {/* 直接刷新到 modal route 时主区域 fallback 到 ProjectDashboard */}
      <Route path="*" element={<ProjectDashboard />} />
    </Routes>
  );
}

/**
 * 把所有 modal 集中挂载在这里。每个 modal 是独立的 route 组件，
 * 自己读 useParams / context，App 不再持有 modal 的 open state。
 */
function ModalRoutes() {
  return (
    <Routes>
      <Route path="/mock-service" element={<MockServiceDetail />} />
      <Route path="/mock-service/:serviceId" element={<MockServiceDetail />} />
      <Route path="/projects/logs" element={<ProjectConsole />} />
      <Route path="/repos/new" element={<RepoEditorModal />} />
      <Route path="/repos/:key/edit" element={<RepoEditorModal />} />
      <Route path="/repos/:key/clean" element={<CleanModal />} />
      <Route path="/range-test/new" element={<NewRunModal />} />
      <Route path="*" element={null} />
    </Routes>
  );
}

export default function AppShell() {
  const location = useLocation();
  const isSubWindow = location.search.includes("window=sub");

  // 首屏之后趁空闲预取看板上最常点的几个 modal chunk：首次打开时不用再等加载 + 解析，
  // 否则这段耗时会吃掉进场动画的开头几帧。首屏仍然只加载主 chunk
  useEffect(() => {
    if (isSubWindow) return;
    const id = window.requestIdleCallback(() => {
      loadRepoEditorModal();
      loadCleanModal();
      loadProjectConsole();
    });
    return () => window.cancelIdleCallback(id);
  }, [isSubWindow]);

  return (
    <div className="bg-base text-slate-900 text-sm overflow-hidden h-screen flex flex-col">
      <TitleBar />

      <div className="flex flex-1 overflow-hidden">
        {!isSubWindow && <Sidebar />}

        <main className="min-w-0 flex-1 flex flex-col overflow-hidden">
          {/* 切页 / 首次加载某 page chunk 时短暂留白；fallback null 比 spinner 闪烁更顺 */}
          <Suspense fallback={null}>
            <MainRoutes />
          </Suspense>
        </main>
      </div>

      {/* modal chunk 没下载完之前 modal 不出现，背景照旧 */}
      <Suspense fallback={null}>
        <ModalRoutes />
      </Suspense>

      {createPortal(
        <Toaster
          position="bottom-left"
          richColors
          closeButton
          duration={1500}
          toastOptions={{
            style: {
              fontSize: "12px",
              width:"250px",
              padding: "8px 28px 8px 12px",
            },
            closeButton: {
              pointerEvents: "auto",
              zIndex: 99,
            },
          }}
        />,
        document.body,
      )}
    </div>
  );
}
