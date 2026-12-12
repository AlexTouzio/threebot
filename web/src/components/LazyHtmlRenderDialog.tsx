import type { HtmlRenderDialogProps } from "./HtmlRenderDialog";
import { useT } from "../i18n";
import { optionalView } from "./optionalView";

const Dialog = optionalView(() => import("./HtmlRenderDialog").then(module => module.HtmlRenderDialog));
export function LazyHtmlRenderDialog(props: HtmlRenderDialogProps) {
  const t = useT();
  return <Dialog {...props} failed={
    <div role="alert" className="my-2 rounded-xl bg-card p-3 text-sm text-fg">
      {t("chat.needsConnection")} <button className="underline" onClick={props.onClose}>{t("common.close")}</button>
    </div>
  } />;
}
