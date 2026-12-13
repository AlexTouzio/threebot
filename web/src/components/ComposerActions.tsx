import { useEffect, useRef, useState, type ComponentType, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { Camera, Folder, Image as ImageIcon, Plus } from "lucide-react";
import { takeAttachmentFiles } from "../lib/chatBehavior";
import { IconButton } from "./ui";
import { useT } from "../i18n";

/** One extra line in the composer's menu: a side chat, a fresh session, starting a room over. */
export type ComposerAction = {
  key: string;
  label: string;
  icon: ComponentType<{ size?: number; "aria-hidden"?: boolean | "true" | "false" }>;
  onSelect: () => void;
};

type PickerKind = "file" | "camera" | "library";

/** Distinguishes one composer's inputs from another's, so their rows label the right element. */
let pickerCount = 0;

/**
 * The composer's `+`: attach files (and, on a phone, take a photo or pick one), plus the screen's
 * own actions. The file inputs stay mounted while the menu closes so a picker's result still
 * arrives; the selection owner is remembered per input, because the same component can serve one
 * composer on each screen.
 *
 * A picker row is a `<label>` for its input, not a button that calls `click()`. Leaving the picker
 * to the browser's own activation keeps the request on the tap itself instead of on a scripted
 * click whose user activation has to survive the picker being dismissed with Android's Back
 * gesture. Each mount also gets a fresh `id`, so a new request cannot be matched to an input the
 * browser already answered.
 *
 * The menu is a real menu: it takes focus on its first item, arrows move between them, Escape
 * closes it and gives the `+` back its focus. Items are out of the Tab order, so Tab leaves the
 * menu for the next control, as a menu is expected to.
 */
export function ComposerActions({ mobile, onFiles, actions = [], triggerRef, resetKey }: {
  mobile: boolean;
  onFiles: (files: File[]) => void;
  actions?: ComposerAction[];
  /** The owner's handle on the `+`, to give it focus back after a flow it started. */
  triggerRef?: RefObject<HTMLButtonElement | null>;
  /** Changes when the composer now belongs to another chat or room; the menu must not follow it. */
  resetKey?: string | null;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [inputKeys, setInputKeys] = useState({ file: 0, camera: 0, library: 0 });
  const localTrigger = useRef<HTMLButtonElement>(null);
  const trigger = triggerRef ?? localTrigger;
  const menu = useRef<HTMLDivElement>(null);
  const libraryInput = useRef<HTMLInputElement>(null);
  const cameraInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const selectionOwners = useRef(new WeakMap<HTMLInputElement, typeof onFiles>());
  const [ids] = useState(() => `p${++pickerCount}`);
  /** The id a row labels; it changes with the mount, so the pair is always new together. */
  const pickerId = (kind: PickerKind) => `${ids}-${kind}-${inputKeys[kind]}`;
  const remount = (kind: PickerKind) => setInputKeys((current) => ({ ...current, [kind]: current[kind] + 1 }));
  const pickerInputs = (): Array<[PickerKind, HTMLInputElement | null]> => [
    ["file", fileInput.current],
    ["camera", cameraInput.current],
    ["library", libraryInput.current],
  ];
  const toggleMenu = () => {
    // Android Back can dismiss a picker without change or cancel. Reopening + is the first
    // unambiguous retry. Focus and visibility can return before a valid selection arrives.
    if (!open) {
      for (const [kind, input] of pickerInputs()) {
        if (input && selectionOwners.current.delete(input)) remount(kind);
      }
    }
    setOpen(!open);
  };
  useEffect(() => { setOpen(false); }, [resetKey]);
  useEffect(() => {
    const cleanups = pickerInputs().flatMap(([kind, input]) => {
      if (!input) return [];
      const onCancel = () => {
        selectionOwners.current.delete(input);
        remount(kind);
      };
      input.addEventListener("cancel", onCancel);
      return [() => input.removeEventListener("cancel", onCancel)];
    });
    return () => { for (const cleanup of cleanups) cleanup(); };
  }, [mobile, inputKeys.file, inputKeys.camera, inputKeys.library]);
  const items = () => Array.from(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
  /** `close(true)` gives the `+` its focus back; a click handler on an input passes its event. */
  const close = (focusTrigger?: unknown) => {
    setOpen(false);
    if (focusTrigger === true) trigger.current?.focus();
  };
  // A row's tap reaches its input through the label, so the browser asks for the picker itself; the
  // row records the owner, and the menu closes once the input has taken the request.
  const own = (input: HTMLInputElement | null) => {
    if (input) selectionOwners.current.set(input, onFiles);
  };
  const selected = (kind: PickerKind, input: HTMLInputElement) => {
    const files = takeAttachmentFiles(input);
    const receive = selectionOwners.current.get(input) ?? onFiles;
    selectionOwners.current.delete(input);
    remount(kind);
    if (files.length) receive(files);
  };
  useEffect(() => {
    if (!open) return;
    items()[0]?.focus();
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [open]);
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") { setOpen(false); return; }
    if (event.key === "Escape") { event.preventDefault(); close(true); return; }
    const list = items();
    if (list.length === 0) return;
    const at = list.indexOf(document.activeElement as HTMLElement);
    // Rows are rendered in pickerInputs() order; an action row past them keeps its own Enter.
    const picker = pickerInputs()[at]?.[1];
    if (picker && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); picker.click(); return; }
    const last = list.length - 1;
    const next = event.key === "ArrowDown" ? (at < 0 ? 0 : (at + 1) % list.length)
      : event.key === "ArrowUp" ? (at < 0 ? last : (at - 1 + list.length) % list.length)
        : event.key === "Home" ? 0
          : event.key === "End" ? last
            : -1;
    if (next < 0) return;
    event.preventDefault();
    list[next]?.focus();
  };
  const pick = (action: ComposerAction) => { close(); action.onSelect(); };
  return (
    <div className="relative shrink-0">
      <IconButton ref={trigger} onClick={toggleMenu} className="size-9 bg-hover" aria-label={t("chat.composer.actionsAria")} aria-haspopup="menu" aria-expanded={open}>
        <Plus size={18} />
      </IconButton>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => close()} />
          <div
            ref={menu}
            role="menu"
            aria-label={t("chat.composer.actionsAria")}
            onKeyDown={onKeyDown}
            className="chat-attachment-menu pop-in absolute bottom-11 left-0 z-50 w-[200px] max-w-[calc(100vw-3rem)] rounded-xl border border-line bg-elevated p-1 shadow-[var(--shadow-pop)]"
          >
            <label role="menuitem" tabIndex={-1} htmlFor={pickerId("file")} onClick={() => own(fileInput.current)} className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-[13px] hover:bg-hover">
              <Folder size={14} /> {mobile ? t("chat.composer.chooseFile") : t("chat.composer.attachFiles")}
            </label>
            {mobile && <>
              <label role="menuitem" tabIndex={-1} htmlFor={pickerId("camera")} onClick={() => own(cameraInput.current)} className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-[13px] hover:bg-hover">
                <Camera size={14} /> {t("chat.composer.takePhoto")}
              </label>
              <label role="menuitem" tabIndex={-1} htmlFor={pickerId("library")} onClick={() => own(libraryInput.current)} className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-[13px] hover:bg-hover">
                <ImageIcon size={14} /> {t("chat.composer.photoOrVideo")}
              </label>
            </>}
            {actions.map((action) => (
              <button key={action.key} role="menuitem" tabIndex={-1} onClick={() => pick(action)} className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-[13px] hover:bg-hover">
                <action.icon size={14} aria-hidden="true" /> {action.label}
              </button>
            ))}
          </div>
        </>
      )}
      {/* Keep the inputs mounted while the menu closes so picker results still arrive; use sr-only
          instead of hidden (display: none) and remount after change/cancel for Android WebAPKs.
          The menu closes from the input's own click, once the browser has taken the request. */}
      {mobile && <>
        <input id={pickerId("library")} key={`library-${inputKeys.library}`} ref={libraryInput} aria-label={t("chat.composer.photoLibraryAria")} type="file" accept="image/*,video/*" multiple tabIndex={-1} className="sr-only" onClick={close} onChange={(e) => selected("library", e.currentTarget)} />
        <input id={pickerId("camera")} key={`camera-${inputKeys.camera}`} ref={cameraInput} aria-label={t("chat.composer.takePhotoAria")} type="file" accept="image/*" capture="environment" tabIndex={-1} className="sr-only" onClick={close} onChange={(e) => selected("camera", e.currentTarget)} />
      </>}
      <input id={pickerId("file")} key={`file-${inputKeys.file}`} ref={fileInput} aria-label={t("chat.composer.filesInputAria")} type="file" multiple tabIndex={-1} className="sr-only" onClick={close} onChange={(e) => selected("file", e.currentTarget)} />
    </div>
  );
}
