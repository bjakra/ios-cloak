"""CustomTkinter interface for inspecting and patching IPA archives."""

from __future__ import annotations

from functools import partial
from io import BytesIO
from pathlib import Path
from queue import Empty, SimpleQueue
from threading import Thread
from tkinter import BooleanVar, StringVar, filedialog, messagebox
from typing import Callable, TypeVar

import customtkinter as ctk
from PIL import Image, ImageDraw, ImageOps

from ios_cloak.core import IpaMetadata, PatchOptions, PatchResult, inspect_ipa, patch_ipa


BACKGROUND = ("#F3F6FB", "#0D1420")
SURFACE = ("#FFFFFF", "#182233")
INSET = ("#EDF2FA", "#111A29")
BORDER = ("#D7E0EE", "#2B3A51")
TEXT = ("#152039", "#EDF2FC")
MUTED = ("#465978", "#A9B8D1")
ACCENT = ("#2856B8", "#87A9FF")
ACCENT_HOVER = ("#20499E", "#A7C0FF")
ON_ACCENT = ("#FFFFFF", "#111D37")
ERROR = ("#A32139", "#FF9AAB")

PREVIEW_SIZE = 72
PREVIEW_PIXELS = 2 * PREVIEW_SIZE
EMPTY_PREVIEW = Image.new("RGBA", (PREVIEW_PIXELS, PREVIEW_PIXELS))
ICON_FORMATS = ("PNG", "JPEG", "WEBP")
METADATA_LABELS = ("Name", "Bundle ID", "Version", "Build", "Min iOS", "PlugIns", "Watch apps", "Assets.car")
EDIT_FIELDS = (
    ("app_name", "New App Name"),
    ("bundle_id", "New Bundle ID"),
    ("version", "Version"),
    ("build_number", "Build Number"),
    ("minimum_os_version", "Minimum iOS Version"),
)
IOS_OPTIONS = (
    ("strip_extensions", "Strip PlugIns/Watch"),
    ("enable_file_sharing", "Enable Files app sharing"),
    ("remove_supported_devices", "Remove UISupportedDevices"),
    ("strip_code_signature", "Strip _CodeSignature"),
)
JobResult = TypeVar("JobResult")


def _render_preview(source: Path | BytesIO) -> Image.Image:
    with Image.open(source, formats=ICON_FORMATS) as image:
        rgba = ImageOps.exif_transpose(image).convert("RGBA")
    white = Image.new("RGBA", rgba.size, "white")
    white.alpha_composite(rgba)
    size = PREVIEW_PIXELS
    preview = ImageOps.fit(white, (size, size), method=Image.Resampling.LANCZOS)
    mask = Image.new("L", preview.size)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, size - 1, size - 1), radius=size // 5, fill=255)
    preview.putalpha(mask)
    return preview


class IpaEditor(ctk.CTk):
    def __init__(self) -> None:
        super().__init__(fg_color=BACKGROUND)
        self.title("iOS Cloak")
        self.geometry("1000x800")
        self.minsize(800, 570)
        self.grid_columnconfigure(0, weight=1)
        self.grid_rowconfigure(1, weight=1)
        self.protocol("WM_DELETE_WINDOW", self._close)

        self._ipa_path: Path | None = None
        self._metadata: IpaMetadata | None = None
        self._icon_path: Path | None = None
        self._busy = False
        self._updates: SimpleQueue[Callable[[], None]] = SimpleQueue()
        self._edit_controls: list[ctk.CTkEntry | ctk.CTkButton | ctk.CTkCheckBox] = []
        self._fields = {key: StringVar(master=self) for key, _ in EDIT_FIELDS}
        defaults = PatchOptions()
        self._options = {
            key: BooleanVar(master=self, value=getattr(defaults, key)) for key, _ in IOS_OPTIONS
        }

        self._build_header()
        workspace = ctk.CTkScrollableFrame(self, fg_color="transparent", corner_radius=0)
        workspace.grid(row=1, column=0, sticky="nsew", padx=(24, 16))
        workspace.grid_columnconfigure((0, 1), weight=1, uniform="columns")
        left = ctk.CTkFrame(workspace, fg_color="transparent")
        right = ctk.CTkFrame(workspace, fg_color="transparent")
        left.grid(row=0, column=0, sticky="new", padx=(0, 8))
        right.grid(row=0, column=1, sticky="new", padx=(8, 0))
        self._build_source(left)
        self._build_activity(left)
        self._build_identity(right)
        self._build_icon_picker(right)
        self._build_options(right)
        self._build_footer()
        self._refresh_controls()

    def _build_header(self) -> None:
        header = ctk.CTkFrame(self, fg_color="transparent")
        header.grid(row=0, column=0, sticky="ew", padx=24, pady=(16, 12))
        ctk.CTkLabel(header, text="iOS Cloak", text_color=TEXT, font=ctk.CTkFont(size=30, weight="bold")).pack(
            side="left"
        )
        appearance = ctk.CTkSegmentedButton(
            header, values=["Light", "Dark"], command=ctk.set_appearance_mode,
            fg_color=INSET, unselected_color=INSET, unselected_hover_color=BORDER,
            selected_color=("#D4E1FD", "#304572"), selected_hover_color=("#C5D8FC", "#40598A"),
            text_color=TEXT,
        )
        appearance.set(ctk.get_appearance_mode())
        appearance.pack(side="right")

    @staticmethod
    def _card(parent: ctk.CTkFrame, title: str) -> ctk.CTkFrame:
        card = ctk.CTkFrame(parent, fg_color=SURFACE, border_color=BORDER, border_width=1, corner_radius=14)
        card.pack(fill="x", pady=(0, 14))
        ctk.CTkLabel(
            card, text=title, text_color=TEXT, font=ctk.CTkFont(size=17, weight="bold"),
        ).pack(anchor="w", padx=16, pady=(12, 6))
        return card

    @staticmethod
    def _secondary_button(parent: ctk.CTkFrame, text: str, command: Callable[[], None]) -> ctk.CTkButton:
        return ctk.CTkButton(
            parent, text=text, command=command, width=0, height=32,
            fg_color=INSET, hover_color=BORDER, text_color=TEXT,
        )

    def _build_source(self, parent: ctk.CTkFrame) -> None:
        card = self._card(parent, "Input IPA")
        self._choose_ipa_button = self._secondary_button(card, "Choose IPA…", self._choose_ipa)
        self._choose_ipa_button.pack(anchor="w", padx=16, pady=(0, 10))
        self._input_name, self._current_preview = self._preview_row(card, "No IPA selected", "No icon")

        details = ctk.CTkFrame(card, fg_color="transparent")
        details.pack(fill="x", padx=16, pady=(2, 12))
        details.grid_columnconfigure(1, weight=1)
        self._metadata_values = []
        for row, name in enumerate(METADATA_LABELS):
            ctk.CTkLabel(details, text=name, text_color=MUTED, anchor="nw", width=98, height=23).grid(
                row=row, column=0, sticky="nw", padx=(0, 8)
            )
            value = ctk.CTkLabel(details, text="—", text_color=TEXT, anchor="w", justify="left",
                                 wraplength=198, height=23)
            value.grid(row=row, column=1, sticky="ew")
            self._metadata_values.append(value)

    def _build_activity(self, parent: ctk.CTkFrame) -> None:
        card = self._card(parent, "Activity")
        self._log_box = ctk.CTkTextbox(
            card, height=160, fg_color=INSET, text_color=TEXT, state="disabled", wrap="word",
        )
        self._log_box.pack(fill="x", padx=16, pady=(0, 16))

    def _build_identity(self, parent: ctk.CTkFrame) -> None:
        card = self._card(parent, "App identity")
        ctk.CTkLabel(card, text="Leave fields blank to keep current values.", text_color=MUTED).pack(
            anchor="w", padx=16
        )
        form = ctk.CTkFrame(card, fg_color="transparent")
        form.pack(fill="x", padx=16, pady=(4, 14))
        form.grid_columnconfigure(1, weight=1)
        for row, (key, name) in enumerate(EDIT_FIELDS):
            ctk.CTkLabel(form, text=name, text_color=TEXT, height=32).grid(
                row=row, column=0, sticky="nw", padx=(0, 10), pady=4,
            )
            field = ctk.CTkFrame(form, fg_color="transparent")
            field.grid(row=row, column=1, sticky="ew", pady=4)
            entry = ctk.CTkEntry(
                field, textvariable=self._fields[key], height=32, width=80,
                fg_color=INSET, border_color=BORDER, text_color=TEXT,
            )
            entry.pack(fill="x")
            self._edit_controls.append(entry)
            if key == "bundle_id":
                self._bundle_entry = entry
                suffix = self._secondary_button(field, "+ Clone Suffix", self._add_clone_suffix)
                suffix.pack(anchor="w", pady=(4, 0))
                self._edit_controls.append(suffix)

    @staticmethod
    def _preview_row(card: ctk.CTkFrame, text: str, placeholder: str) -> tuple[ctk.CTkLabel, ctk.CTkLabel]:
        row = ctk.CTkFrame(card, fg_color="transparent")
        row.pack(fill="x", padx=16, pady=(0, 10))
        tile = ctk.CTkFrame(row, fg_color=INSET, corner_radius=16)
        tile.pack(side="left", padx=(0, 12))
        preview = ctk.CTkLabel(
            tile, text=placeholder, width=PREVIEW_SIZE, height=PREVIEW_SIZE,
            text_color=MUTED, font=ctk.CTkFont(size=12),
        )
        preview.pack()
        name = ctk.CTkLabel(row, text=text, text_color=TEXT, wraplength=220, anchor="w", justify="left")
        name.pack(side="left", fill="x", expand=True)
        return name, preview

    def _build_icon_picker(self, parent: ctk.CTkFrame) -> None:
        card = self._card(parent, "Replacement icon")
        self._icon_name, self._replacement_preview = self._preview_row(card, "PNG, JPG, or WebP", "No icon")
        actions = ctk.CTkFrame(card, fg_color="transparent")
        actions.pack(fill="x", padx=16, pady=(0, 14))
        choose = self._secondary_button(actions, "Choose Image…", self._choose_icon)
        choose.pack(side="left")
        self._edit_controls.append(choose)
        self._clear_icon_button = self._secondary_button(actions, "Clear", self._clear_icon)
        self._clear_icon_button.pack(side="left", padx=(8, 0))

    def _build_options(self, parent: ctk.CTkFrame) -> None:
        card = self._card(parent, "iOS options")
        for key, name in IOS_OPTIONS:
            checkbox = ctk.CTkCheckBox(
                card, text=name, variable=self._options[key], border_color=MUTED,
                fg_color=ACCENT, hover_color=ACCENT_HOVER, checkmark_color=ON_ACCENT, text_color=TEXT,
            )
            checkbox.pack(anchor="w", padx=16, pady=(0, 8))
            self._edit_controls.append(checkbox)

    def _build_footer(self) -> None:
        footer = ctk.CTkFrame(self, fg_color=SURFACE, corner_radius=12)
        footer.grid(row=2, column=0, sticky="ew", padx=24, pady=(4, 16))
        footer.grid_columnconfigure(0, weight=1)
        self._status = ctk.CTkLabel(
            footer, text="Choose an IPA to begin.", text_color=MUTED, anchor="w",
            justify="left", wraplength=450,
        )
        self._status.grid(row=0, column=0, sticky="ew", padx=16, pady=(8, 4))
        self._progress = ctk.CTkProgressBar(footer, progress_color=ACCENT, fg_color=INSET, height=7)
        self._progress.grid(row=1, column=0, sticky="ew", padx=16, pady=(0, 13))
        self._progress.set(0)
        self._patch_button = ctk.CTkButton(
            footer, text="Patch & Save IPA…", command=self._patch_and_save, height=40, width=172,
            fg_color=ACCENT, hover_color=ACCENT_HOVER, text_color=ON_ACCENT,
            font=ctk.CTkFont(size=14, weight="bold"),
        )
        self._patch_button.grid(row=0, column=1, rowspan=2, padx=(0, 12), pady=9)

    def _refresh_controls(self) -> None:
        ready = self._ipa_path is not None and not self._busy
        self._choose_ipa_button.configure(state="disabled" if self._busy else "normal")
        for control in self._edit_controls:
            control.configure(state="normal" if ready else "disabled")
        self._clear_icon_button.configure(state="normal" if ready and self._icon_path else "disabled")
        self._patch_button.configure(state="normal" if ready else "disabled")

    def _set_status(self, text: str, *, error: bool = False) -> None:
        self._status.configure(text=text, text_color=ERROR if error else MUTED)

    def _log(self, message: str) -> None:
        self._log_box.configure(state="normal")
        self._log_box.insert("end", message + "\n")
        self._log_box.see("end")
        self._log_box.configure(state="disabled")

    def _show_error(self, title: str, message: str) -> None:
        self._set_status(title, error=True)
        self._log(f"{title} — {message}")
        messagebox.showerror(title, message, parent=self)

    def _run_job(
        self, work: Callable[[], JobResult], on_success: Callable[[JobResult], None], error_title: str,
    ) -> None:
        self._busy = True
        self._refresh_controls()

        def worker() -> None:
            # Only the main thread may read or update Tk state.
            try:
                result = work()
            except Exception as exc:
                callback = partial(self._show_error, error_title, str(exc) or type(exc).__name__)
            else:
                callback = partial(on_success, result)
            self._updates.put(partial(self._finish_job, callback))

        Thread(target=worker, daemon=True).start()
        self.after(30, self._poll_updates)

    def _finish_job(self, callback: Callable[[], None]) -> None:
        try:
            callback()
        finally:
            self._busy = False
            self._refresh_controls()

    def _poll_updates(self) -> None:
        for _ in range(32):
            try:
                callback = self._updates.get_nowait()
            except Empty:
                break
            callback()
        if self._busy:
            self.after(30, self._poll_updates)

    def _choose_ipa(self) -> None:
        path = filedialog.askopenfilename(parent=self, title="Choose an IPA", filetypes=[("iOS app archive", "*.ipa")])
        if path:
            self._inspect_path(Path(path))

    def _inspect_path(self, path: Path) -> None:
        self._set_status("Inspecting IPA…")
        self._progress.set(0)
        self._log(f"Inspecting {path.name}")

        def inspect() -> tuple[IpaMetadata, Image.Image | None]:
            metadata = inspect_ipa(path)
            preview = None
            if metadata.icon_bytes:
                try:
                    preview = _render_preview(BytesIO(metadata.icon_bytes))
                except (OSError, ValueError, Image.DecompressionBombError):
                    # A preview failure should not hide usable archive metadata.
                    pass
            return metadata, preview

        self._run_job(inspect, lambda result: self._show_metadata(path, *result), "Could not inspect IPA")

    def _show_metadata(self, path: Path, metadata: IpaMetadata, preview: Image.Image | None) -> None:
        self._ipa_path = path
        self._metadata = metadata
        self._input_name.configure(text=path.name)
        self._set_preview(self._current_preview, preview, "Unavailable")
        values = (
            metadata.app_name, metadata.bundle_id, metadata.version, metadata.build_number,
            metadata.minimum_os_version, str(metadata.plugins_count), str(metadata.watch_count),
            "Present" if metadata.has_assets_car else "Absent",
        )
        for label, value in zip(self._metadata_values, values):
            label.configure(text=value or "—")
        for field in self._fields.values():
            field.set("")
        self._clear_icon()
        self._set_status("Ready to patch.")
        self._log(f"Loaded {path.name}")

    @staticmethod
    def _set_preview(label: ctk.CTkLabel, preview: Image.Image | None, placeholder: str = "") -> None:
        bitmap = preview if preview is not None else EMPTY_PREVIEW
        image = ctk.CTkImage(light_image=bitmap, size=(PREVIEW_SIZE, PREVIEW_SIZE))
        label.configure(image=image, text="" if preview is not None else placeholder)

    def _add_clone_suffix(self) -> None:
        field = self._fields["bundle_id"]
        bundle_id = field.get().strip()
        if not bundle_id and self._metadata:
            bundle_id = self._metadata.bundle_id
        if not bundle_id:
            self._set_status("Enter a bundle ID before adding a clone suffix.", error=True)
            self._bundle_entry.focus_set()
            return
        field.set(f"{bundle_id}.clone")
        self._set_status("Ready to patch.")

    def _choose_icon(self) -> None:
        path = filedialog.askopenfilename(
            parent=self, title="Choose a replacement icon",
            filetypes=[("Icon image", ("*.png", "*.jpg", "*.jpeg", "*.webp"))],
        )
        if not path:
            return
        icon_path = Path(path)
        self._set_status("Loading icon preview…")
        self._run_job(
            lambda: _render_preview(icon_path),
            lambda preview: self._show_replacement_icon(icon_path, preview),
            "Could not load icon",
        )

    def _show_replacement_icon(self, path: Path, preview: Image.Image) -> None:
        self._icon_path = path
        self._icon_name.configure(text=path.name)
        self._set_preview(self._replacement_preview, preview)
        self._set_status("Ready to patch.")

    def _clear_icon(self) -> None:
        self._icon_path = None
        self._icon_name.configure(text="PNG, JPG, or WebP")
        self._set_preview(self._replacement_preview, None, "No icon")
        self._refresh_controls()

    def _patch_and_save(self) -> None:
        source = self._ipa_path
        if source is None or self._busy:
            return
        filename = filedialog.asksaveasfilename(
            parent=self, title="Save patched IPA", defaultextension=".ipa",
            filetypes=[("iOS app archive", "*.ipa")],
            initialdir=str(source.parent), initialfile=f"{source.stem}-patched.ipa",
        )
        if not filename:
            return
        output = Path(filename)
        if output.suffix.lower() != ".ipa":
            self._show_error("Use an .ipa extension", "Choose a filename ending in .ipa.")
            return

        fields = {key: field.get().strip() or None for key, field in self._fields.items()}
        options = PatchOptions(
            app_name=fields["app_name"],
            bundle_id=fields["bundle_id"],
            version=fields["version"],
            build_number=fields["build_number"],
            minimum_os_version=fields["minimum_os_version"],
            icon_path=self._icon_path,
            strip_extensions=self._options["strip_extensions"].get(),
            enable_file_sharing=self._options["enable_file_sharing"].get(),
            remove_supported_devices=self._options["remove_supported_devices"].get(),
            strip_code_signature=self._options["strip_code_signature"].get(),
        )
        self._progress.set(0)
        self._set_status("Preparing patch…")
        self._log(f"Patching {source.name}")

        def report_progress(percent: int, message: str) -> None:
            self._updates.put(partial(self._show_progress, percent, message))

        self._run_job(
            lambda: patch_ipa(source, output, options, on_progress=report_progress),
            partial(self._show_result, source),
            "Could not patch IPA",
        )

    def _show_progress(self, percent: int, message: str) -> None:
        self._progress.set(percent / 100)
        self._set_status(f"{percent}% · {message}")
        self._log(f"{percent:>3}%  {message}")

    def _show_result(self, source: Path, result: PatchResult) -> None:
        self._progress.set(1)
        self._set_status(f"Saved {result.output_path.name}")
        self._log(f"Saved to {result.output_path}")
        for line in result.summary:
            self._log(line)
        details = "\n".join(f"• {line}" for line in result.summary)
        message = f"Saved to\n{result.output_path}"
        if details:
            message += f"\n\n{details}"
        messagebox.showinfo("IPA saved", message, parent=self)
        if source == result.output_path:
            self.after_idle(self._inspect_path, source)

    def _close(self) -> None:
        if self._busy:
            self._set_status("Wait for the current operation to finish.")
        else:
            self.destroy()


def main() -> None:
    ctk.set_appearance_mode("Dark")
    IpaEditor().mainloop()


if __name__ == "__main__":
    main()
