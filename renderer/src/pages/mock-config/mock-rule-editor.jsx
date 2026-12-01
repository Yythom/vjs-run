import { useEffect, useRef, useState } from "react";
import set from "lodash-es/set";
import { useForm, useFieldArray, Controller, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import clsx from "../../utils/clsx";
import { toast } from "sonner";
import JsonEditor from "../../components/json-editor";
import RecommendMockModal from "./recommend-mock-modal";
import BackendCurlModal from "./backend-curl-modal";
import RequestSchemaPanel, { ScopeTag, formatExample } from "./request-schema-panel";
import AnnotatedJson, { CopyJsonButton } from "./annotated-json";
import { METHODS, prettyJson } from "./utils";
import { parseJsonLossless } from "../../../../src/mock/json-lossless.js";
import useModalNav from "../../hooks/use-modal-nav";
import useResource from "../../hooks/use-resource";

const statusText = z.string().refine(
  (v) => {
    const trimmed = v.trim();
    if (trimmed === "") return true;
    const status = Number(trimmed);
    return Number.isInteger(status) && status >= 200 && status <= 599;
  },
  { message: "HTTP status 必须是 200–599 的整数" },
);

const delayText = z.string().refine(
  (v) => {
    const trimmed = v.trim();
    return trimmed === "" || (Number.isInteger(Number(trimmed)) && Number(trimmed) >= 0);
  },
  { message: "延时必须是大于等于 0 的整数" },
);

// 必填的 JSON 文本（变体 / 按次返回的每一项都必须给出响应）
const requiredJsonText = (message) =>
  z.string().refine(
    (v) => {
      if (!v.trim()) return false;
      try {
        JSON.parse(v);
        return true;
      } catch {
        return false;
      }
    },
    { message },
  );

// 变体的匹配条件：一行 = 作用域 + key + 期望值（等值匹配）
const conditionSchema = z.object({
  scope: z.enum(["query", "header", "body"]),
  key: z.string().refine((v) => v.trim().length > 0, { message: "条件 key 不能为空" }),
  value: z.string(),
});

const variantSchema = z.object({
  name: z
    .string()
    .refine((v) => v.trim().length > 0, { message: "变体名不能为空" })
    .refine((v) => v.trim().length <= 60, { message: "变体名最多 60 字符" }),
  enabled: z.boolean(),
  status: statusText,
  delay: delayText,
  // 变体 response 必填（规则顶层才是兜底）
  responseText: requiredJsonText("变体 Response 必须是合法 JSON（必填）"),
  conditions: z.array(conditionSchema).min(1, "至少要一个匹配条件"),
});

// 按次返回的一项：与规则顶层「返回什么」同构（Status / Delay / Response）
const sequenceItemSchema = z.object({
  status: statusText,
  delay: delayText,
  responseText: requiredJsonText("Response 必须是合法 JSON（必填）"),
});

const ruleSchema = z
  .object({
    enabled: z.boolean(),
    method: z.string().min(1),
    path: z.string().refine((v) => v.trim().startsWith("/"), {
      message: "Path 必须以 / 开头",
    }),
    status: statusText,
    delay: delayText,
    responseText: z.string().refine(
      (v) => {
        if (!v.trim()) return true;
        try {
          JSON.parse(v);
          return true;
        } catch {
          return false;
        }
      },
      { message: "Response JSON 格式错误" },
    ),
    sequence: z.array(sequenceItemSchema),
    variants: z.array(variantSchema),
  })
  .superRefine((values, ctx) => {
    const seen = new Set();
    values.variants.forEach((variant, index) => {
      const name = variant.name.trim();
      if (seen.has(name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["variants", index, "name"],
          message: `变体名重复：${name}`,
        });
      }
      seen.add(name);
      const keys = new Set();
      variant.conditions.forEach((cond, condIndex) => {
        const pair = `${cond.scope}:${cond.key.trim()}`;
        if (keys.has(pair)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["variants", index, "conditions", condIndex, "key"],
            message: "同作用域下条件 key 重复",
          });
        }
        keys.add(pair);
      });
    });
  });

// when 对象 ↔ 条件行 的双向转换。展示时原始值 String()、对象/数组 JSON.stringify；
// 提交时 body 值尝试 JSON.parse（与 CLI 语义一致），query/header 保持字符串。
const SCOPE_TO_WHEN_KEY = { query: "query", header: "headers", body: "body" };

function whenToConditions(when) {
  const rows = [];
  for (const [scope, whenKey] of Object.entries(SCOPE_TO_WHEN_KEY)) {
    const group = when?.[whenKey];
    if (!group || typeof group !== "object") continue;
    for (const [key, value] of Object.entries(group)) {
      rows.push({
        scope,
        key,
        value: typeof value === "object" && value !== null ? JSON.stringify(value) : String(value),
      });
    }
  }
  return rows;
}

function conditionsToWhen(conditions) {
  const when = {};
  for (const cond of conditions) {
    const whenKey = SCOPE_TO_WHEN_KEY[cond.scope];
    const key = cond.scope === "header" ? cond.key.trim().toLowerCase() : cond.key.trim();
    let value = cond.value;
    if (cond.scope === "body") {
      try {
        value = parseJsonLossless(cond.value); // 2→数字、true→布尔、{"a":1}→对象；失败按字符串
        // 超出安全范围的大整数（雪花 ID）保留原文，否则 1850123456789012345 会被存成 …2200（与 CLI 一致）
        if (Number.isInteger(value) && !Number.isSafeInteger(value)) value = cond.value.trim();
      } catch {
        // 保留原字符串
      }
    }
    (when[whenKey] ||= {})[key] = value;
  }
  return when;
}

function variantToValues(variant) {
  return {
    name: variant.name || "",
    enabled: variant.enabled !== false,
    status: variant.status === undefined ? "" : String(variant.status),
    delay: variant.delay === undefined ? "" : String(variant.delay),
    responseText: prettyJson(variant.response),
    conditions: whenToConditions(variant.when),
  };
}

function valuesToVariant(values) {
  const status = values.status.trim();
  const delay = values.delay.trim();
  return {
    name: values.name.trim(),
    enabled: values.enabled,
    when: conditionsToWhen(values.conditions),
    ...(status ? { status: Number(status) } : {}),
    ...(delay ? { delay: Number(delay) } : {}),
    response: parseJsonLossless(values.responseText),
  };
}

function sequenceItemToValues(item) {
  return {
    status: item.status === undefined ? "" : String(item.status),
    delay: item.delay === undefined ? "" : String(item.delay),
    responseText: prettyJson(item.response),
  };
}

function valuesToSequenceItem(values) {
  const status = values.status.trim();
  const delay = values.delay.trim();
  return {
    ...(status ? { status: Number(status) } : {}),
    ...(delay ? { delay: Number(delay) } : {}),
    response: parseJsonLossless(values.responseText),
  };
}

// 表单的 Method 只提供 METHODS 里的选项。规则里存着别的值时（手改文件写错、
// 早期留下的 "*"），select 会掉到第一项显示成 GET，而 RHF 内部还留着原值——
// 界面和「保存后写进去的东西」就对不上了。先归一，保证所见即所存。
function toFormMethod(raw) {
  const method = String(raw || "").toUpperCase();
  return METHODS.includes(method) ? method : METHODS[0];
}

function ruleToValues(rule, route) {
  if (!rule) {
    return {
      enabled: false,
      method: toFormMethod(route?.method),
      path: route?.path || "",
      status: "",
      delay: "",
      responseText: prettyJson({
        rc: 0,
        code: "SUCCESS",
        message: "success",
        data: {},
      }),
      sequence: [],
      variants: [],
    };
  }
  return {
    enabled: rule.enabled !== false,
    method: toFormMethod(rule.method || route?.method),
    path: rule.path || route?.path || "",
    status: rule.status === undefined ? "" : String(rule.status),
    delay: rule.delay === undefined ? "" : String(rule.delay),
    responseText: prettyJson(rule.response),
    sequence: Array.isArray(rule.sequence) ? rule.sequence.map(sequenceItemToValues) : [],
    variants: Array.isArray(rule.variants) ? rule.variants.map(variantToValues) : [],
  };
}

function valuesToRule(values) {
  const path = values.path.trim();
  const method = values.method.toUpperCase();
  const status = values.status.trim();
  const delay = values.delay.trim();
  const responseText = values.responseText.trim();
  // 无损解析：粘贴进来的后端响应里有雪花 ID 时按原文保存（与 CLI 一致）
  const response = responseText ? parseJsonLossless(responseText) : undefined;
  const sequence = values.sequence.map(valuesToSequenceItem);
  const variants = values.variants.map(valuesToVariant);

  return {
    enabled: values.enabled,
    method,
    path,
    ...(status ? { status: Number(status) } : {}),
    ...(delay ? { delay: Number(delay) } : {}),
    ...(response !== undefined ? { response } : {}),
    ...(sequence.length ? { sequence } : {}),
    ...(variants.length ? { variants } : {}),
  };
}

/**
 * path/variants 的展示型订阅拆成叶子组件：MockRuleEditor 顶层不再调 watch()，
 * 输入 Path 时只重渲染这几个小组件，而不是整个编辑器树。
 */
function PreviewUrl({ control, mockBaseUrl }) {
  const path = useWatch({ control, name: "path" }) || "";
  return (
    <span className="text-[11px] text-slate-400 font-mono truncate max-w-[500px]">
      {path ? `${mockBaseUrl}${path}` : mockBaseUrl}
    </span>
  );
}

function FallbackResponseTitle({ control }) {
  const [variants, sequence] = useWatch({ control, name: ["variants", "sequence"] });
  const hint =
    variants?.length && sequence?.length
      ? "（兜底：无变体命中、且按次返回用完后返回）"
      : variants?.length
        ? "（兜底：无变体命中时返回）"
        : sequence?.length
          ? "（按次返回用完后返回）"
          : "";
  return <div className="text-xs font-bold text-slate-700">Response JSON{hint}</div>;
}

/**
 * 底部 Response 区块：「编辑」页是可写的 JSON 编辑器（真正会被保存的内容），
 * 「响应示例」页是 swagger 定义推导出的只读响应结构（带类型/描述注释），
 * 和上方请求 Body 的 JSON 视图同一套渲染。swagger 没定义响应时不显示该标签。
 */
function ResponseSection({ control, errors, responseSchema }) {
  const [tab, setTab] = useState("edit");
  const hasExample = responseSchema?.sample !== undefined;
  const showExample = hasExample && tab === "example";

  const tabClass = (active) =>
    clsx(
      "px-2.5 py-1 rounded-lg text-[11px] font-semibold transition-colors duration-150 cursor-pointer border",
      active
        ? "bg-violet-500/10 text-violet-700 border-violet-200/70"
        : "bg-white text-slate-500 border-slate-200 hover:bg-slate-50",
    );

  // 根节点的 flex-1：吃掉滚动区里 请求参数/变体 之后剩下的高度（底部按钮栏是
  // 滚动区的兄弟节点，不在这块里，不会被盖住）；min-h 保证上方内容多到要滚动时，
  // 这块也不会被压扁成一条。
  return (
    <div className="border border-slate-200/70 rounded-xl bg-white shadow-sm overflow-hidden p-3.5 flex flex-col gap-2.5 flex-1 min-h-[280px]">
      <div className="flex items-center gap-2 shrink-0">
        <FallbackResponseTitle control={control} />
        {errors.responseText && (
          <div className="text-[11px] text-red-600 font-medium">
            {errors.responseText.message}
          </div>
        )}
        {hasExample && (
          <div className="ml-auto flex items-center gap-1.5 shrink-0">
            {showExample && (
              <>
                <span className="text-[10px] text-slate-400 font-mono">
                  {responseSchema.status} · {responseSchema.contentType}
                </span>
                <CopyJsonButton text={JSON.stringify(responseSchema.sample, null, 2)} />
              </>
            )}
            <button type="button" onClick={() => setTab("edit")} className={tabClass(!showExample)}>
              MOCK 编辑
            </button>
            <button type="button" onClick={() => setTab("example")} className={tabClass(showExample)}>
              响应示例
            </button>
          </div>
        )}
      </div>
      <div className="flex-1 min-h-0 border border-slate-200/80 rounded-lg overflow-hidden bg-[#fafbfc]">
        {showExample ? (
          <AnnotatedJson
            sample={responseSchema.sample}
            descriptions={responseSchema.descriptions}
            fields={responseSchema.fields}
          />
        ) : (
          <Controller
            name="responseText"
            control={control}
            render={({ field }) => (
              <JsonEditor value={field.value} onChange={field.onChange} height="100%" />
            )}
          />
        )}
      </div>
    </div>
  );
}

/** 依赖 path 是否为空来禁用的底部按钮组 */
function PathActions({ control, onRecommend, onCurl }) {
  const path = useWatch({ control, name: "path" }) || "";
  const disabled = !path.trim();
  return (
    <>
      <button
        type="button"
        onClick={onRecommend}
        disabled={disabled}
        title="根据 swagger schema 生成一份推荐 mock JSON"
        className="px-3 py-1.5 rounded-lg border text-xs font-semibold bg-violet-50 text-violet-700 border-violet-200 hover:bg-violet-100 cursor-pointer transition-colors duration-150 disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1.5 shadow-2xs"
      >
        <svg className="w-3.5 h-3.5 text-violet-600" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" d="M9.813 15.904 9 18.75l-.813-2.846a4.5 4.5 0 0 0-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 0 0 3.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 0 0 3.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 0 0-3.09 3.09Z" />
        </svg>
        <span>推荐数据</span>
      </button>
      <button
        type="button"
        onClick={() => onCurl("backend")}
        disabled={disabled}
        title="使用推荐数据向配置的后端代理地址执行 curl"
        className="px-3 py-1.5 rounded-lg border text-xs font-semibold bg-emerald-500/5 text-emerald-600 border-emerald-200/50 hover:bg-emerald-500/10 cursor-pointer transition-colors duration-150 disabled:opacity-40 disabled:cursor-not-allowed"
      >
        后端调试
      </button>
      <button
        type="button"
        onClick={() => onCurl("local")}
        disabled={disabled}
        title="请求本机已启动的 mock 服务，验证当前接口的实际返回"
        className="px-3 py-1.5 rounded-lg border text-xs font-semibold bg-sky-500/5 text-sky-600 border-sky-200/50 hover:bg-sky-500/10 cursor-pointer transition-colors duration-150 disabled:opacity-40 disabled:cursor-not-allowed"
      >
        本地验证
      </button>
    </>
  );
}

/**
 * 三个弹窗（推荐数据 / curl 调试 / 变体 curl）的开关 state 全部收在这里，
 * 开关弹窗只重渲染本组件，不触碰 MockRuleEditor 顶层。
 * 打开入口通过 openersRef 暴露给外层的按钮（事件调用，不参与渲染数据流）。
 */
function EditorModals({
  serviceId,
  route,
  getValues,
  setValue,
  mockBaseUrl,
  backendBaseUrl,
  onViewLogs,
  openersRef,
}) {
  const [recommendTarget, setRecommendTarget] = useState(null); // null | { method, path }
  const [curlTarget, setCurlTarget] = useState(null); // null | { mode, method, path }
  const [variantCurl, setVariantCurl] = useState(null);

  // 弹窗打开瞬间捕获 method/path，打开期间改 Path 输入框不影响已开的弹窗
  const captureTarget = () => ({
    method: (getValues("method") || route?.method || "GET").toUpperCase(),
    path: getValues("path").trim(),
  });

  useEffect(() => {
    openersRef.current = {
      openRecommend: () => {
        const target = captureTarget();
        if (target.path) setRecommendTarget(target);
      },
      openCurl: (mode) => {
        const target = captureTarget();
        if (target.path) setCurlTarget({ mode, ...target });
      },
      openVariantCurl: (data) => {
        setVariantCurl({ ...data, ...captureTarget() });
      },
    };
    return () => {
      openersRef.current = null;
    };
  });

  const applyRecommend = (text) => {
    setValue("responseText", text, { shouldDirty: true });
    setRecommendTarget(null);
  };

  return (
    <>
      <RecommendMockModal
        open={recommendTarget !== null}
        serviceId={serviceId}
        method={recommendTarget?.method || "GET"}
        path={recommendTarget?.path || ""}
        onClose={() => setRecommendTarget(null)}
        onApply={applyRecommend}
      />
      {curlTarget && (
        <BackendCurlModal
          open
          serviceId={serviceId}
          mode={curlTarget.mode}
          method={curlTarget.method}
          path={curlTarget.path}
          baseUrl={curlTarget.mode === "local" ? mockBaseUrl : backendBaseUrl}
          onClose={() => setCurlTarget(null)}
          onViewLogs={onViewLogs}
        />
      )}
      {variantCurl && (
        <BackendCurlModal
          open
          serviceId={serviceId}
          mode={variantCurl.mode}
          method={variantCurl.method}
          path={variantCurl.path}
          baseUrl={variantCurl.mode === "local" ? mockBaseUrl : backendBaseUrl}
          initialParams={variantCurl.initialParams}
          initialBody={variantCurl.initialBody}
          onClose={() => setVariantCurl(null)}
          onViewLogs={onViewLogs}
        />
      )}
    </>
  );
}

function FieldShell({ label, error, children }) {
  return (
    <div className="flex flex-col gap-1.5 min-w-0">
      <label className="text-xs text-slate-600">{label}</label>
      {children}
      {error && <div className="text-[11px] text-red-600">{error}</div>}
    </div>
  );
}



const CONDITION_SCOPES = [
  { value: "query", label: "Query" },
  { value: "header", label: "Header" },
  { value: "body", label: "Body" },
];

/**
 * 「+ 条件」下拉：列出 swagger 里可做条件的参数，点选即填好 scope/key/示例值。
 * path 参数不在列内——它已经体现在规则的 path 模板（/api/user/{id}）里，
 * 不是请求间的差异，拿来做变体条件没有意义。
 */
function ConditionPicker({ schema, onPick }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);

  useEffect(() => {
    if (!open) return;
    const onDocMouseDown = (event) => {
      if (!wrapRef.current?.contains(event.target)) setOpen(false);
    };
    const onKeyDown = (event) => event.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDocMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onDocMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const options = [
    ...(schema?.parameters || [])
      .filter((p) => p.in !== "path")
      .map((p) => ({
        scope: p.in,
        key: p.name,
        value: formatExample(p.example),
        hint: p.description,
      })),
    ...(schema?.body?.fields || []).map((f) => ({
      scope: "body",
      key: f.path,
      value: formatExample(f.example),
      hint: f.type,
    })),
  ];

  // 只把表单需要的三个字段交出去，hint 仅用于下拉里的展示
  const pick = ({ scope, key, value }) => {
    setOpen(false);
    onPick({ scope, key, value });
  };

  return (
    <div ref={wrapRef} className="relative ml-auto">
      <button
        type="button"
        onClick={() => (options.length ? setOpen(!open) : pick({ scope: "query", key: "", value: "" }))}
        className="text-sky-700 hover:underline"
      >
        + 条件{options.length > 0 && (open ? " ▲" : " ▼")}
      </button>
      {open && (
        <div className="absolute z-20 top-full right-0 mt-1 w-[300px] max-h-[260px] overflow-y-auto rounded-md border border-border bg-card shadow-lg py-1">
          <div className="px-2.5 py-1 text-[10px] text-slate-400">
            来自 swagger 的请求参数
          </div>
          {options.map((option) => (
            <button
              key={`${option.scope}:${option.key}`}
              type="button"
              onClick={() => pick(option)}
              className="w-full px-2.5 py-1.5 flex items-center gap-2 hover:bg-hover text-left cursor-pointer"
            >
              <ScopeTag scope={option.scope} />
              <span className="text-[11px] text-slate-900 truncate">{option.key}</span>
              {option.value !== "" && (
                <span className="ml-auto text-[10px] text-slate-400 font-mono truncate max-w-[110px] shrink-0">
                  {option.value}
                </span>
              )}
            </button>
          ))}
          <button
            type="button"
            onClick={() => pick({ scope: "query", key: "", value: "" })}
            className="w-full px-2.5 py-1.5 text-[11px] text-slate-600 hover:bg-hover text-left border-t border-border mt-1 cursor-pointer"
          >
            自定义条件…
          </button>
        </div>
      )}
    </div>
  );
}

// 一个变体的条件行（嵌套 useFieldArray 必须独立成组件）
function ConditionRows({ control, register, errors, variantIndex, requestSchema }) {
  const { fields, append, remove } = useFieldArray({
    control,
    name: `variants.${variantIndex}.conditions`,
  });
  const conditionErrors = errors.variants?.[variantIndex]?.conditions;

  return (
    <div className="px-4 py-3.5 border-b border-slate-100 bg-slate-50/20 flex flex-col gap-2.5">
      <div className="flex items-center gap-2 mb-1">
        <span className="text-[11px] font-bold text-slate-500 tracking-wider">匹配条件（全部满足才生效）</span>
        {typeof conditionErrors?.message === "string" && (
          <span className="text-red-600 text-xs">{conditionErrors.message}</span>
        )}
        <ConditionPicker schema={requestSchema} onPick={append} />
      </div>
      {fields.length === 0 ? (
        <div className="text-[11px] text-slate-400 py-1 pl-1 font-normal italic">
          暂无匹配条件，请在右上角点击“+ 条件”添加参数或自定义条件
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {fields.map((field, condIndex) => {
            const rowErrors = conditionErrors?.[condIndex];
            return (
              <div key={field.id} className="flex items-center gap-2 flex-wrap bg-white/60 p-2 border border-slate-200/50 rounded-lg shadow-sm">
                <span className="text-[10px] font-bold text-slate-400 w-8 text-center shrink-0">
                  {condIndex === 0 ? "IF" : "AND"}
                </span>
                <select
                  {...register(`variants.${variantIndex}.conditions.${condIndex}.scope`)}
                  className="bg-slate-100 border border-slate-200 hover:bg-slate-200/40 rounded-lg px-2.5 py-1.5 text-xs text-slate-700 outline-none w-[88px] shrink-0 font-semibold cursor-pointer appearance-none transition-all text-center"
                >
                  {CONDITION_SCOPES.map((s) => (
                    <option key={s.value} value={s.value}>
                      {s.label}
                    </option>
                  ))}
                </select>
                <input
                  {...register(`variants.${variantIndex}.conditions.${condIndex}.key`)}
                  placeholder="字段 key (例如 filter.type)"
                  className="bg-white border border-slate-200 rounded-lg px-3 py-1.5 text-xs text-slate-800 placeholder-slate-400 outline-none focus:border-violet-500 focus:ring-1 focus:ring-violet-500/20 transition-all flex-1 min-w-[120px] font-mono shadow-sm"
                />
                <span className="text-slate-400 text-xs font-bold shrink-0 px-0.5">==</span>
                <input
                  {...register(`variants.${variantIndex}.conditions.${condIndex}.value`)}
                  placeholder="期望值"
                  className="bg-white border border-slate-200 rounded-lg px-3 py-1.5 text-xs text-slate-800 placeholder-slate-400 outline-none focus:border-violet-500 focus:ring-1 focus:ring-violet-500/20 transition-all flex-1 min-w-[120px] font-mono shadow-sm"
                />
                <button
                  type="button"
                  onClick={() => remove(condIndex)}
                  title="删除条件"
                  className="shrink-0 px-2 py-1.5 rounded-md text-[11px] text-red-500 hover:bg-red-500/10 hover:text-red-700 font-bold transition-all duration-150 cursor-pointer"
                >
                  ✕
                </button>
                {rowErrors?.key && (
                  <span className="text-[11px] text-red-600 shrink-0">{rowErrors.key.message}</span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function VariantCard({ control, register, errors, index, onRemove, onVariantCurl, requestSchema }) {
  const variantErrors = errors.variants?.[index];
  const isEnabled = useWatch({
    control,
    name: `variants.${index}.enabled`,
    defaultValue: true,
  });

  return (
    <div className={clsx(
      "border border-slate-200 rounded-xl bg-white shadow-sm shrink-0 border-l-4 mb-4 last:mb-0 transition-all duration-200",
      isEnabled ? "border-l-emerald-500" : "border-l-violet-500/80"
    )}>
      <div className="px-4 py-3 flex items-center gap-3 border-b border-slate-100 bg-slate-50/40 flex-wrap">
        <span className="text-xs font-bold text-slate-400 shrink-0">#{index + 1}</span>
        <input
          {...register(`variants.${index}.name`)}
          placeholder="变体名称 (描述该变体用途)"
          className="bg-white border border-slate-200 rounded-lg px-3 py-1.5 text-xs text-slate-800 placeholder-slate-400 focus:border-violet-500 focus:ring-1 focus:ring-violet-500/20 transition-all flex-1 min-w-[180px] font-semibold outline-none"
        />
        <input
          {...register(`variants.${index}.status`)}
          placeholder="Status"
          className="bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs text-slate-800 placeholder-slate-400 focus:border-violet-500 focus:ring-1 focus:ring-violet-500/20 transition-all w-16 shrink-0 text-center font-medium outline-none"
        />
        <input
          {...register(`variants.${index}.delay`)}
          placeholder="Delay"
          className="bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs text-slate-800 placeholder-slate-400 focus:border-violet-500 focus:ring-1 focus:ring-violet-500/20 transition-all w-16 shrink-0 text-center font-medium outline-none"
        />
        <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 shrink-0 cursor-pointer">
          <span className="relative inline-flex items-center">
            <input
              type="checkbox"
              {...register(`variants.${index}.enabled`)}
              className="sr-only peer"
            />
            <div className="w-7 h-4 bg-slate-200 rounded-full peer peer-checked:after:translate-x-3 peer-checked:bg-violet-600 after:content-[''] after:absolute after:top-[2px] after:start-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-3 after:w-3 after:transition-all"></div>
          </span>
          启用
        </label>
        <div className="flex gap-1.5 ml-auto shrink-0 items-center">
          {onVariantCurl && (
            <>
              <button
                type="button"
                onClick={() => onVariantCurl(index, "local")}
                title="使用该变体的匹配条件，请求本地 mock 服务进行验证"
                className="shrink-0 px-2 py-0.5 rounded-md border border-sky-200 bg-sky-50 text-[10px] text-sky-700 hover:bg-sky-100 font-semibold cursor-pointer transition-colors duration-150 flex items-center gap-1 shadow-2xs"
              >
                <svg className="w-2.5 h-2.5 text-sky-600" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="m3.75 13.5 10.5-11.25L12 10.5h8.25L9.75 21.75 12 13.5H3.75Z" />
                </svg>
                <span>本地验证</span>
              </button>
              <button
                type="button"
                onClick={() => onVariantCurl(index, "backend")}
                title="使用该变体的匹配条件，请求代理的真实后端服务进行调试"
                className="shrink-0 px-2 py-0.5 rounded-md border border-emerald-200 bg-emerald-50 text-[10px] text-emerald-700 hover:bg-emerald-100 font-semibold cursor-pointer transition-colors duration-150 flex items-center gap-1 shadow-2xs"
              >
                <svg className="w-2.5 h-2.5 text-emerald-600" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="m3.75 13.5 10.5-11.25L12 10.5h8.25L9.75 21.75 12 13.5H3.75Z" />
                </svg>
                <span>后端调试</span>
              </button>
            </>
          )}
          <button
            type="button"
            onClick={onRemove}
            className="shrink-0 px-2 py-0.5 rounded-md border border-red-200 bg-red-500/5 text-[10px] text-red-600 hover:bg-red-500/10 hover:text-red-700 font-semibold cursor-pointer transition-colors duration-150"
          >
            删除
          </button>
        </div>

      </div>
      {(variantErrors?.name || variantErrors?.status || variantErrors?.delay) && (
        <div className="px-4 pt-2 text-[11px] text-red-600 font-medium">
          {variantErrors.name?.message || variantErrors.status?.message || variantErrors.delay?.message}
        </div>
      )}
      <ConditionRows
        control={control}
        register={register}
        errors={errors}
        variantIndex={index}
        requestSchema={requestSchema}
      />
      <div className="px-4 py-3.5 bg-white">
        <div className="text-[11px] font-bold text-slate-500 mb-1.5 flex items-center gap-2">
          <span>Response JSON (命中时返回此响应)</span>
          {variantErrors?.responseText && (
            <span className="text-red-600 font-medium">{variantErrors.responseText.message}</span>
          )}
        </div>
        <div className="h-[160px] border border-slate-200 rounded-lg overflow-hidden bg-slate-50/20 shadow-inner">
          <Controller
            name={`variants.${index}.responseText`}
            control={control}
            render={({ field }) => (
              <JsonEditor value={field.value} onChange={field.onChange} height="100%" />
            )}
          />
        </div>
      </div>
    </div>
  );
}


function VariantsSection({ control, register, errors, onVariantCurl, requestSchema }) {
  const { fields, append, remove } = useFieldArray({ control, name: "variants" });
  const [open, setOpen] = useState(fields.length > 0);

  const addVariant = () => {
    append({
      name: `变体${fields.length + 1}`,
      enabled: true,
      status: "",
      delay: "",
      responseText: prettyJson({ rc: 0, code: "SUCCESS", message: "success", data: {} }),
      conditions: [{ scope: "query", key: "", value: "" }],
    });
    setOpen(true);
  };

  return (
    <div className="border border-slate-200/70 rounded-xl bg-white shadow-sm shrink-0 p-3.5 flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="text-xs font-bold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer hover:text-slate-900 transition-colors outline-none"
        >
          <span className={clsx("inline-block transition-transform duration-200", open && "rotate-90")}>▸</span>
          响应变体 ({fields.length})
        </button>
        <span className="text-[11px] text-slate-400 truncate">
          按条件返回不同响应，从上到下第一条命中生效；都不命中回退下方兜底
        </span>
        <button
          type="button"
          onClick={addVariant}
          className="ml-auto shrink-0 px-2.5 py-1 rounded-lg border text-xs font-semibold bg-sky-500/5 text-sky-600 border-sky-200/60 hover:bg-sky-500/10 cursor-pointer transition-colors duration-150"
        >
          + 添加变体
        </button>
      </div>
      {open && fields.length > 0 && (
        <div className="flex flex-col gap-3 pt-1">
          {fields.map((field, index) => (
            <VariantCard
              key={field.id}
              control={control}
              register={register}
              errors={errors}
              index={index}
              onRemove={() => remove(index)}
              onVariantCurl={onVariantCurl}
              requestSchema={requestSchema}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function SequenceItemCard({ control, register, errors, index, count, onMove, onRemove }) {
  const itemErrors = errors.sequence?.[index];
  const message =
    itemErrors?.status?.message || itemErrors?.delay?.message || itemErrors?.responseText?.message;
  const moveClass =
    "shrink-0 px-1.5 py-0.5 rounded-md border border-slate-200 bg-white text-[10px] text-slate-500 hover:bg-slate-50 font-semibold cursor-pointer transition-colors duration-150 disabled:opacity-30 disabled:cursor-not-allowed";

  return (
    <div className="border border-slate-200 rounded-xl bg-white shadow-sm shrink-0 border-l-4 border-l-sky-400">
      <div className="px-4 py-2.5 flex items-center gap-3 border-b border-slate-100 bg-slate-50/40 flex-wrap">
        <span className="text-xs font-bold text-slate-600 shrink-0">第 {index + 1} 次</span>
        <input
          {...register(`sequence.${index}.status`)}
          placeholder="Status"
          className="bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs text-slate-800 placeholder-slate-400 focus:border-violet-500 focus:ring-1 focus:ring-violet-500/20 transition-all w-16 shrink-0 text-center font-medium outline-none"
        />
        <input
          {...register(`sequence.${index}.delay`)}
          placeholder="Delay"
          className="bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs text-slate-800 placeholder-slate-400 focus:border-violet-500 focus:ring-1 focus:ring-violet-500/20 transition-all w-16 shrink-0 text-center font-medium outline-none"
        />
        {message && <span className="text-[11px] text-red-600 font-medium">{message}</span>}
        <div className="flex gap-1.5 ml-auto shrink-0 items-center">
          <button type="button" onClick={() => onMove(index, index - 1)} disabled={index === 0} title="上移" className={moveClass}>
            ↑
          </button>
          <button type="button" onClick={() => onMove(index, index + 1)} disabled={index === count - 1} title="下移" className={moveClass}>
            ↓
          </button>
          <button
            type="button"
            onClick={onRemove}
            className="shrink-0 px-2 py-0.5 rounded-md border border-red-200 bg-red-500/5 text-[10px] text-red-600 hover:bg-red-500/10 hover:text-red-700 font-semibold cursor-pointer transition-colors duration-150"
          >
            删除
          </button>
        </div>
      </div>
      <div className="px-4 py-3 bg-white">
        <div className="h-[140px] border border-slate-200 rounded-lg overflow-hidden bg-slate-50/20 shadow-inner">
          <Controller
            name={`sequence.${index}.responseText`}
            control={control}
            render={({ field }) => (
              <JsonEditor value={field.value} onChange={field.onChange} height="100%" />
            )}
          />
        </div>
      </div>
    </div>
  );
}

/**
 * 按次返回：没命中变体的第 n 次请求返回第 n 项，用完回到下方 Response。
 * 计数在 mock 后台进程里：保存规则会自动从头数，不改规则想重测时点「重新计数」。
 */
function SequenceSection({ serviceId, control, register, errors, getValues }) {
  const { fields, append, remove, move } = useFieldArray({ control, name: "sequence" });
  const [open, setOpen] = useState(fields.length > 0);

  // 新增默认复制上一项（轮询常见的是连续几次相同的「处理中」）；第一项从下方 Response 复制一份改
  const addItem = () => {
    const items = getValues("sequence");
    const last = items[items.length - 1];
    append(
      last
        ? { ...last }
        : {
            status: "",
            delay: "",
            responseText:
              getValues("responseText").trim() ||
              prettyJson({ rc: 0, code: "SUCCESS", message: "success", data: {} }),
          },
    );
    setOpen(true);
  };

  const resetCount = async () => {
    const result = await window.electronAPI.resetMockSequence(serviceId);
    if (result?.success) toast.success("已重新计数，下一次请求从第 1 项开始");
    else toast.error(result?.error || "重新计数失败");
  };

  return (
    <div className="border border-slate-200/70 rounded-xl bg-white shadow-sm shrink-0 p-3.5 flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="text-xs font-bold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer hover:text-slate-900 transition-colors outline-none"
        >
          <span className={clsx("inline-block transition-transform duration-200", open && "rotate-90")}>▸</span>
          按次返回 ({fields.length})
        </button>
        <span className="text-[11px] text-slate-400 truncate">
          第 n 次请求返回第 n 项，用完回到下方 Response；命中变体的请求不计次，保存规则后从头数
        </span>
        <div className="ml-auto flex items-center gap-1.5 shrink-0">
          {fields.length > 0 && (
            <button
              type="button"
              onClick={resetCount}
              title="不改规则也能让下一次请求从第 1 项开始（mock 重启、保存规则也会从头数）"
              className="px-2.5 py-1 rounded-lg border text-xs font-semibold bg-white text-slate-600 border-slate-200 hover:bg-slate-50 cursor-pointer transition-colors duration-150"
            >
              重新计数
            </button>
          )}
          <button
            type="button"
            onClick={addItem}
            className="px-2.5 py-1 rounded-lg border text-xs font-semibold bg-sky-500/5 text-sky-600 border-sky-200/60 hover:bg-sky-500/10 cursor-pointer transition-colors duration-150"
          >
            + 添加一次
          </button>
        </div>
      </div>
      {open && fields.length > 0 && (
        <div className="flex flex-col gap-3 pt-1">
          {fields.map((field, index) => (
            <SequenceItemCard
              key={field.id}
              control={control}
              register={register}
              errors={errors}
              index={index}
              count={fields.length}
              onMove={move}
              onRemove={() => remove(index)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Editor 自治：内部持有表单状态 (react-hook-form + zod)。
 * 父组件只传初始 rule/route 和 onSubmit/onDelete。
 *
 * 选中项变化时父组件用 key={selectedKey} 触发 Editor 重挂，
 * 重挂会让 useForm 用新的 defaultValues 初始化 —— 替代旧的 in-render setState 同步。
 *
 * 同一选中项的 rule 引用变化（保存后 reload）时，用 in-render reset() 同步外部数据。
 */
export default function MockRuleEditor({
  serviceId,
  rule,
  route,
  hasSavedRule,
  mockBaseUrl,
  backendBaseUrl,
  onSubmit,
  onDelete,
  onDirtyChange,
  confirm,
}) {
  const {
    register,
    control,
    handleSubmit,
    setValue,
    reset,
    getValues,
    formState: { errors, isSubmitting, isDirty },
  } = useForm({
    resolver: zodResolver(ruleSchema),
    defaultValues: ruleToValues(rule, route),
  });

  // 外部 rule 引用变化（保存后 reload）时同步表单。
  // 同一 selectedKey 下保存成功 → rules reload → rule ref 变 → reset。
  const [prevRule, setPrevRule] = useState(rule);
  if (rule !== prevRule) {
    setPrevRule(rule);
    reset(ruleToValues(rule, route));
  }

  // 把「表单有未保存改动」上报给父组件，用于切换选中项时拦截丢失。
  // 回调经 ref 转发：即使父组件某天传了不稳定的回调，卸载清理也只在真正卸载时跑。
  const onDirtyChangeRef = useRef(onDirtyChange);
  useEffect(() => {
    onDirtyChangeRef.current = onDirtyChange;
  });
  useEffect(() => {
    onDirtyChangeRef.current?.(isDirty);
  }, [isDirty]);
  // 卸载时补一次 false，避免残留的 dirty 状态误拦下一次切换。
  useEffect(() => () => onDirtyChangeRef.current?.(false), []);

  // 请求参数 schema：只在挂载时按「选中项自带的 method/path」拉一次
  // （编辑器有 key={selectedKey}，切换接口会重挂）。不跟 watch("path") 走，
  // 否则用户在 Path 输入框里每敲一个字都会触发一次重量级的 swagger 解析。
  const schemaMethod = (route?.method || rule?.method || "").toUpperCase();
  const schemaPath = route?.path || rule?.path || "";
  const {
    data: requestSchema,
    loading: schemaLoading,
    error: schemaError,
  } = useResource(async () => {
    // 自定义规则（spec 外的路径）没有 route，swagger 里查不到，不必发请求
    if (!route || !schemaPath) return null;
    const result = await window.electronAPI.getMockRequestSchema({
      method: schemaMethod,
      path: schemaPath,
      serviceId,
    });
    if (!result?.success) throw new Error(result?.error || "读取请求参数失败");
    return result;
  }, [schemaMethod, schemaPath, serviceId, Boolean(route)]);

  // 弹窗 state 全部下沉到 EditorModals，顶层只留一个 opener ref：
  // 开/关弹窗不再触发整个编辑器重渲染。
  const modalOpenersRef = useRef(null);

  const handleVariantCurl = (idx, mode) => {
    const variantValues = getValues(`variants.${idx}`);
    if (!variantValues) return;

    const params = {};
    const bodyObj = {};

    (variantValues.conditions || []).forEach((c) => {
      if (!c.key) return;
      const val = c.value;
      if (c.scope === "query") {
        params[c.key] = val;
      } else if (c.scope === "body") {
        let parsedVal = val;
        try {
          parsedVal = JSON.parse(val);
        } catch {
          // Keep raw string
        }
        set(bodyObj, c.key, parsedVal);
      }
    });

    modalOpenersRef.current?.openVariantCurl({
      mode,
      initialParams: params,
      initialBody: Object.keys(bodyObj).length > 0 ? bodyObj : null,
    });
  };
  const openModal = useModalNav();
  const handleViewLogs = () => {
    const logRoute = serviceId ? `/mock-service/${serviceId}` : "/mock-service";
    if (window.electronAPI?.openWindow) {
      window.electronAPI.openWindow(logRoute);
    } else {
      openModal(logRoute);
    }
  };
  const submit = handleSubmit(async (values) => {
    try {
      // 已启用的规则直接保存；未启用时才问要不要顺便启用
      const choice = values.enabled
        ? "alt"
        : await confirm({
            title: "保存 Mock 规则",
            message: `这条规则当前未启用，保存时要一并启用吗？\n\n${(values.method || "").toUpperCase()} ${values.path || ""}`,
            confirmText: "保存并启用",
            altText: "仅保存",
            cancelText: "取消",
          });

      if (choice === false) {
        return; // 取消保存
      }

      const shouldEnable = choice === true;
      const finalValues = {
        ...values,
        enabled: shouldEnable ? true : values.enabled,
      };

      // 用户在覆盖确认里取消 / 保存失败时，表单保持原样
      const saved = await onSubmit(valuesToRule(finalValues));

      if (saved !== false && shouldEnable) {
        setValue("enabled", true, { shouldDirty: false });
      }
    } catch (e) {
      toast.error(e.message || String(e));
    }
  });

  // Cmd/Ctrl+S 保存。保存中（含等确认框）不重复触发；编辑器自己就在弹框里，
  // 只有最上层弹框是编辑器所在的那个时才响应，叠在上面的其它弹框开着时不抢快捷键
  const formRef = useRef(null);
  const saveShortcutRef = useRef(null);
  useEffect(() => {
    saveShortcutRef.current = isSubmitting ? null : submit;
  });
  useEffect(() => {
    const onKeyDown = (e) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "s") return;
      e.preventDefault();
      const dialogs = document.querySelectorAll('[role="dialog"]');
      const topDialog = dialogs[dialogs.length - 1];
      if (topDialog && !topDialog.contains(formRef.current)) return;
      saveShortcutRef.current?.();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);


  return (
    <>
      <form
        ref={formRef}
        onSubmit={submit}
        className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden"
      >
        <div className="p-4 border-b border-border bg-slate-50/40 shrink-0 flex flex-col gap-3">
          <div className="grid grid-cols-[120px_1fr_90px_100px] gap-3">
            <FieldShell label="Method" error={errors.method?.message}>
              <select
                {...register("method")}
                className="bg-white border border-slate-200 rounded-lg px-3 py-2 text-xs text-slate-800 outline-none shadow-sm focus:border-violet-500 focus:ring-1 focus:ring-violet-500/20 transition-all w-full appearance-none cursor-pointer font-semibold"
              >
                {METHODS.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </FieldShell>
            <FieldShell label="Path" error={errors.path?.message}>
              <input
                {...register("path")}
                placeholder="/api/example"
                className="bg-white border border-slate-200 rounded-lg px-3 py-2 text-xs text-slate-800 placeholder-slate-400 outline-none shadow-sm focus:border-violet-500 focus:ring-1 focus:ring-violet-500/20 transition-all w-full font-mono"
              />
            </FieldShell>
            <FieldShell label="Status" error={errors.status?.message}>
              <input
                {...register("status")}
                placeholder="200"
                className="bg-white border border-slate-200 rounded-lg px-3 py-2 text-xs text-slate-800 placeholder-slate-400 outline-none shadow-sm focus:border-violet-500 focus:ring-1 focus:ring-violet-500/20 transition-all w-full text-center font-medium"
              />
            </FieldShell>
            <FieldShell label="Delay (ms)" error={errors.delay?.message}>
              <input
                {...register("delay")}
                placeholder="0"
                className="bg-white border border-slate-200 rounded-lg px-3 py-2 text-xs text-slate-800 placeholder-slate-400 outline-none shadow-sm focus:border-violet-500 focus:ring-1 focus:ring-violet-500/20 transition-all w-full text-center font-medium"
              />
            </FieldShell>
          </div>
          <div className="flex items-center justify-between pt-0.5">
            <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-700 shrink-0 cursor-pointer">
              <span className="relative inline-flex items-center">
                <input
                  type="checkbox"
                  {...register("enabled")}
                  className="sr-only peer"
                />
                <div className="w-7 h-4 bg-slate-200 rounded-full peer peer-checked:after:translate-x-3 peer-checked:bg-violet-600 after:content-[''] after:absolute after:top-[2px] after:start-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-3 after:w-3 after:transition-all"></div>
              </span>
              启用 Mock
            </label>
            <PreviewUrl control={control} mockBaseUrl={mockBaseUrl} />
          </div>
        </div>


        <div className="flex-1 min-h-0 flex flex-col overflow-y-auto p-4 gap-4 bg-slate-50/30">
          <RequestSchemaPanel
            schema={requestSchema}
            loading={schemaLoading}
            error={schemaError ? schemaError.message || String(schemaError) : ""}
          />
          <VariantsSection
            control={control}
            register={register}
            errors={errors}
            onVariantCurl={handleVariantCurl}
            requestSchema={requestSchema}
          />
          <SequenceSection
            serviceId={serviceId}
            control={control}
            register={register}
            errors={errors}
            getValues={getValues}
          />
          <ResponseSection
            control={control}
            errors={errors}
            responseSchema={requestSchema?.response}
          />
        </div>

        <div className="shrink-0 border-t border-border px-4 py-3 flex items-center justify-between bg-slate-50/60">
          <span className="text-[11px] font-medium text-slate-500">
            {!hasSavedRule ? "未保存" : isDirty ? "有未保存改动" : "已保存"}
          </span>
          <div className="flex items-center gap-2 shrink-0">
            {hasSavedRule && (
              <button
                type="button"
                onClick={onDelete}
                disabled={isSubmitting}
                className="px-3 py-1.5 rounded-lg border text-xs font-semibold bg-red-500/5 text-red-600 border-red-200/40 hover:bg-red-500/10 hover:text-red-700 transition-all duration-150 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
              >
                删除规则
              </button>
            )}
            <PathActions
              control={control}
              onRecommend={() => modalOpenersRef.current?.openRecommend()}
              onCurl={(mode) => modalOpenersRef.current?.openCurl(mode)}
            />
            <div className="w-[1px] h-5 bg-slate-200 mx-1 shrink-0"></div>
            <button
              type="submit"
              disabled={isSubmitting}
              title="保存（⌘S）"
              className="px-4 py-1.5 rounded-lg text-xs font-bold bg-violet-600 text-white border-violet-600 hover:bg-violet-700 hover:border-violet-700 shadow-sm shadow-violet-500/20 transition-all duration-150 disabled:opacity-50 cursor-pointer"
            >
              {isSubmitting ? "保存中…" : "保存"}
            </button>
          </div>
        </div>
      </form>

      <EditorModals
        serviceId={serviceId}
        route={route}
        getValues={getValues}
        setValue={setValue}
        mockBaseUrl={mockBaseUrl}
        backendBaseUrl={backendBaseUrl}
        onViewLogs={handleViewLogs}
        openersRef={modalOpenersRef}
      />
    </>
  );
}

