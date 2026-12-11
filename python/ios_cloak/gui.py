"""CustomTkinter interface for inspecting and patching IPA archives."""

from __future__ import annotations

from functools import partial
from io import BytesIO
from pathlib import Path
from queue import Empty, SimpleQueue
import re
from tempfile import NamedTemporaryFile, TemporaryDirectory
from threading import Thread
from tkinter import BooleanVar, Canvas, Event, StringVar, colorchooser, filedialog, messagebox
from typing import Callable, TypeVar

import customtkinter as ctk
from PIL import Image, ImageChops, ImageDraw, ImageOps, ImageTk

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
IPA_FILE_TYPES = [("iOS app archive", "*.ipa"), ("All files", "*.*")]
OUTPUT_ICON_SIZE = 1024
EDITOR_IMAGE_LIMIT = 2048
UNDO_LIMIT = 12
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


def _read_icon(source: Path | BytesIO, max_size: int | None = None) -> Image.Image:
    with Image.open(source, formats=ICON_FORMATS) as image:
        if max_size is not None:
            image.thumbnail((max_size, max_size), Image.Resampling.LANCZOS)
        return ImageOps.exif_transpose(image).convert("RGBA")


def _flatten(image: Image.Image, background: str) -> Image.Image:
    flat = Image.new("RGBA", image.size, background)
    flat.alpha_composite(image)
    return flat.convert("RGB")


def _render_preview(image: Image.Image) -> Image.Image:
    size = PREVIEW_PIXELS
    preview = ImageOps.fit(_flatten(image, "white"), (size, size), method=Image.Resampling.LANCZOS)
    mask = Image.new("L", preview.size)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, size - 1, size - 1), radius=size // 5, fill=255)
    preview.putalpha(mask)
    return preview


def _inspect_with_preview(path: Path) -> tuple[IpaMetadata, Image.Image | None]:
    metadata = inspect_ipa(path)
    preview = None
    if metadata.icon_bytes is not None:
        try:
            preview = _render_preview(_read_icon(BytesIO(metadata.icon_bytes)))
        except (OSError, ValueError, Image.DecompressionBombError):
            # A preview failure should not hide usable archive metadata.
            pass
    return metadata, preview


def _next_clone_id(bundle_id: str) -> str:
    match = re.search(r"\.clone([0-9]*)$", bundle_id)
    if match is None:
        return f"{bundle_id}.clone"
    return f"{bundle_id[:match.start()]}.clone{int(match[1] or '1') + 1}"


def _square_with_padding(image: Image.Image) -> Image.Image:
    side = max(image.size)
    square = Image.new("RGBA", (side, side))
    square.paste(image, ((side - image.width) // 2, (side - image.height) // 2))
    return square


def _trim_bounds(image: Image.Image, tolerance: int) -> tuple[int, int, int, int]:
    full = (0, 0, image.width, image.height)
    corners = ((0, 0), (image.width - 1, 0), (0, image.height - 1), (image.width - 1, image.height - 1))
    alpha = image.getchannel("A")
    threshold = [0] * (tolerance + 1) + [255] * (255 - tolerance)
    visible = alpha.point(threshold).getbbox()
    if visible != full or any(alpha.getpixel(point) <= tolerance for point in corners):
        return visible or full

    rgb = image.convert("RGB")
    samples = [rgb.getpixel(point) for point in corners]
    for sample in samples:
        # A shared color at three corners is evidence of a uniform margin.
        if sum(max(abs(a - b) for a, b in zip(sample, other)) <= tolerance for other in samples) >= 3:
            red, green, blue = ImageChops.difference(rgb, Image.new("RGB", rgb.size, sample)).split()
            delta = ImageChops.lighter(red, ImageChops.lighter(green, blue))
            return delta.point(threshold).getbbox() or full
    return full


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
        self._icon_temp: TemporaryDirectory | None = None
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
        actions = ctk.CTkFrame(card, fg_color="transparent")
        actions.pack(fill="x", padx=16, pady=(0, 10))
        self._choose_ipa_button = self._secondary_button(actions, "Choose IPA…", self._choose_ipa)
        self._choose_ipa_button.pack(side="left")
        template = self._secondary_button(actions, "Copy from Template IPA…", self._choose_template)
        template.pack(side="left", padx=(8, 0))
        self._edit_controls.append(template)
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
        self._edit_icon_button = self._secondary_button(actions, "Edit Icon…", self._edit_icon)
        self._edit_icon_button.pack(side="left", padx=(8, 0))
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
        has_icon = self._icon_path is not None or (
            self._metadata is not None and self._metadata.icon_bytes is not None
        )
        self._edit_icon_button.configure(state="normal" if ready and has_icon else "disabled")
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
        path = filedialog.askopenfilename(parent=self, title="Choose an IPA", filetypes=IPA_FILE_TYPES)
        if path:
            self._inspect_path(Path(path))

    def _inspect_path(self, path: Path) -> None:
        self._set_status("Inspecting IPA…")
        self._progress.set(0)
        self._log(f"Inspecting {path.name}")

        self._run_job(
            partial(_inspect_with_preview, path),
            lambda result: self._show_metadata(path, *result),
            "Could not inspect IPA",
        )

    def _choose_template(self) -> None:
        filename = filedialog.askopenfilename(parent=self, title="Choose a template IPA", filetypes=IPA_FILE_TYPES)
        if not filename:
            return
        path = Path(filename)
        self._set_status("Inspecting template IPA…")
        self._run_job(
            partial(_inspect_with_preview, path),
            lambda result: self._show_template(path, *result),
            "Could not inspect template IPA",
        )

    def _show_template(self, path: Path, metadata: IpaMetadata, preview: Image.Image | None) -> None:
        self._set_status("Ready to patch.")
        dialog = ctk.CTkToplevel(self, fg_color=BACKGROUND)
        dialog.title("Copy from Template IPA")
        dialog.resizable(False, False)
        card = self._card(dialog, "Template IPA")
        name, icon = self._preview_row(card, path.name, "No icon")
        name.configure(wraplength=290)
        self._set_preview(icon, preview, "Unavailable")
        assets = "Assets.car present" if metadata.has_assets_car else "Assets.car absent"
        counts = f"{metadata.plugins_count} PlugIns · {metadata.watch_count} Watch apps · {assets}"
        ctk.CTkLabel(card, text=counts, text_color=MUTED).pack(anchor="w", padx=16, pady=(0, 10))
        card.pack_configure(padx=16, pady=(16, 10))

        choices = self._card(dialog, "Choose settings to copy")
        choices.pack_configure(padx=16, pady=(0, 10))
        form = ctk.CTkFrame(choices, fg_color="transparent")
        form.pack(fill="x", padx=16, pady=(0, 12))
        form.grid_columnconfigure(1, weight=1)
        items = (
            ("app_name", "App Name", metadata.app_name),
            ("bundle_id", "Bundle ID", metadata.bundle_id),
            ("icon", "App Icon", "Available" if preview is not None else "Unavailable"),
            ("version", "Version", metadata.version),
            ("build_number", "Build Number", metadata.build_number),
            ("minimum_os_version", "Minimum iOS Version", metadata.minimum_os_version),
            ("enable_file_sharing", "Files app sharing", "On" if metadata.file_sharing_enabled else "Off"),
        )
        selected = {key: BooleanVar(master=dialog) for key, _, _ in items}
        append_suffix = BooleanVar(master=dialog)

        def update_choices() -> None:
            suffix.configure(state="normal" if selected["bundle_id"].get() and metadata.bundle_id else "disabled")
            apply_button.configure(state="normal" if any(item.get() for item in selected.values()) else "disabled")

        for row, (key, label, value) in enumerate(items):
            if row >= 2:
                row += 1
            checkbox = ctk.CTkCheckBox(form, text=label, variable=selected[key], command=update_choices)
            checkbox.grid(row=row, column=0, sticky="w", padx=(0, 12), pady=4)
            if key == "icon" and preview is None:
                checkbox.configure(state="disabled")
            ctk.CTkLabel(form, text=value or "—", text_color=MUTED, justify="left", wraplength=216).grid(
                row=row, column=1, sticky="w",
            )
        suffix = ctk.CTkCheckBox(form, text="Append .clone suffix", variable=append_suffix, state="disabled")
        suffix.grid(row=2, column=0, columnspan=2, sticky="w", padx=(24, 0), pady=(0, 6))

        def apply() -> None:
            if selected["icon"].get() and metadata.icon_bytes is not None and preview is not None:
                try:
                    self._use_generated_icon(metadata.icon_bytes, preview, f"Icon from {path.name}")
                except OSError as exc:
                    messagebox.showerror("Could not copy template icon", str(exc), parent=dialog)
                    return
            for key, field in self._fields.items():
                if selected[key].get():
                    value = getattr(metadata, key)
                    if key == "bundle_id" and value and append_suffix.get():
                        value = _next_clone_id(value)
                    field.set(value)
            if selected["enable_file_sharing"].get():
                self._options["enable_file_sharing"].set(metadata.file_sharing_enabled)
            self._set_status("Template settings copied.")
            self._log(f"Copied selected settings from {path.name}")
            dialog.destroy()

        actions = ctk.CTkFrame(dialog, fg_color="transparent")
        actions.pack(fill="x", padx=16, pady=(0, 16))
        apply_button = ctk.CTkButton(actions, text="Copy Selected", command=apply, state="disabled")
        apply_button.pack(side="right")
        self._secondary_button(actions, "Cancel", dialog.destroy).pack(side="right", padx=(0, 8))
        self._show_modal(dialog)

    def _show_modal(self, dialog: ctk.CTkToplevel) -> None:
        def claim_focus() -> None:
            dialog.grab_set()
            dialog.focus_set()

        dialog.transient(self)
        if dialog.winfo_viewable():
            claim_focus()
        else:
            dialog.bind("<Map>", lambda event: claim_focus() if event.widget is dialog else None, add="+")
        dialog.bind("<Escape>", lambda _event: dialog.destroy(), add="+")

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
        field.set(_next_clone_id(bundle_id))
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
            lambda: _render_preview(_read_icon(icon_path)),
            lambda preview: self._show_replacement_icon(icon_path, preview),
            "Could not load icon",
        )

    def _edit_icon(self) -> None:
        source: Path | BytesIO
        if self._icon_path is not None:
            source = self._icon_path
        elif self._metadata is not None and self._metadata.icon_bytes is not None:
            source = BytesIO(self._metadata.icon_bytes)
        else:
            return
        self._set_status("Opening icon editor…")
        self._run_job(
            partial(_read_icon, source, EDITOR_IMAGE_LIMIT),
            self._show_icon_editor,
            "Could not open icon editor",
        )

    def _show_icon_editor(self, image: Image.Image) -> None:
        self._set_status("Ready to patch.")
        self._show_modal(IconEditorDialog(self, image, self._apply_edited_icon))

    def _apply_edited_icon(self, dialog: ctk.CTkToplevel, image: Image.Image) -> bool:
        try:
            with BytesIO() as png:
                image.save(png, format="PNG")
                self._use_generated_icon(png.getvalue(), _render_preview(image.convert("RGBA")), "Edited icon.png")
        except OSError as exc:
            messagebox.showerror("Could not save edited icon", str(exc), parent=dialog)
            return False
        return True

    def _use_generated_icon(self, data: bytes, preview: Image.Image, name: str) -> None:
        if self._icon_temp is None:
            self._icon_temp = TemporaryDirectory(prefix="ios-cloak-icons-")
        with NamedTemporaryFile(dir=self._icon_temp.name, suffix=".png", delete=False) as png:
            png.write(data)
        self._show_replacement_icon(Path(png.name), preview, name)

    def _show_replacement_icon(self, path: Path, preview: Image.Image, name: str | None = None) -> None:
        self._icon_path = path
        self._icon_name.configure(text=name or path.name)
        self._set_preview(self._replacement_preview, preview)
        self._set_status("Ready to patch.")
        self._refresh_controls()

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
            filetypes=IPA_FILE_TYPES,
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

    def destroy(self) -> None:
        try:
            super().destroy()
        finally:
            if self._icon_temp is not None:
                self._icon_temp.cleanup()


class IconEditorDialog(ctk.CTkToplevel):
    def __init__(
        self, parent: IpaEditor, image: Image.Image, on_apply: Callable[[ctk.CTkToplevel, Image.Image], bool],
    ) -> None:
        super().__init__(parent, fg_color=BACKGROUND)
        self.title("Edit Icon")
        self.geometry("880x680")
        self.minsize(630, 460)
        self.grid_columnconfigure(0, weight=1)
        self.grid_rowconfigure(0, weight=1)
        self._on_apply = on_apply
        self._original = image
        self._image = image.copy()
        self._background = "#ffffff"
        self._brush_color = "#2856b8"
        self._history: list[tuple[Image.Image, str]] = []
        self._start: tuple[int, int] | None = None
        self._last_point: tuple[int, int] | None = None
        self._trim_box: tuple[int, int, int, int] | None = None
        self._redraw_id: str | None = None
        self._photo: ImageTk.PhotoImage | None = None
        self._view = (0, 0, 1, 1)

        canvas_bg = INSET[ctk.get_appearance_mode() == "Dark"]
        self._canvas = Canvas(self, bg=canvas_bg, highlightthickness=0, cursor="crosshair")
        self._canvas.grid(row=0, column=0, sticky="nsew", padx=(14, 8), pady=(14, 8))
        self._canvas_image = self._canvas.create_image(0, 0, anchor="nw")

        tools = ctk.CTkScrollableFrame(self, width=216, fg_color=SURFACE)
        tools.grid(row=0, column=1, sticky="ns", padx=(0, 14), pady=(14, 8))
        self._build_tools(tools)
        self._build_actions()
        self._canvas.bind("<Configure>", lambda _event: self._schedule_redraw())
        self._canvas.bind("<ButtonPress-1>", self._pointer_down)
        self._canvas.bind("<B1-Motion>", self._pointer_move)
        self._canvas.bind("<ButtonRelease-1>", self._pointer_up)
        self.bind("<Control-z>", lambda _event: self._undo())
        self._update_status()
        self._schedule_redraw()

    def _build_tools(self, tools: ctk.CTkScrollableFrame) -> None:
        self._tool = ctk.CTkSegmentedButton(
            tools, values=["Crop", "Brush", "Eraser"], command=self._switch_tool,
        )
        self._tool.pack(fill="x", pady=(6, 12))
        self._tool.set("Crop")

        button = IpaEditor._secondary_button
        self._tolerance_text = ctk.CTkLabel(tools, text="Trim tolerance: 20", text_color=MUTED)
        self._tolerance_text.pack(anchor="w")
        self._tolerance = ctk.CTkSlider(tools, from_=0, to=100, number_of_steps=100, command=self._preview_trim)
        self._tolerance.set(20)
        self._tolerance.pack(fill="x", pady=(0, 8))
        button(tools, "Auto-Trim to Square", self._auto_trim).pack(fill="x")
        button(tools, "Rotate 90°", lambda: self._transform(Image.Transpose.ROTATE_270)).pack(fill="x", pady=6)
        flips = ctk.CTkFrame(tools, fg_color="transparent")
        flips.pack(fill="x", pady=(0, 12))
        button(flips, "Flip H", lambda: self._transform(Image.Transpose.FLIP_LEFT_RIGHT)).pack(
            side="left", fill="x", expand=True, padx=(0, 3),
        )
        button(flips, "Flip V", lambda: self._transform(Image.Transpose.FLIP_TOP_BOTTOM)).pack(
            side="left", fill="x", expand=True, padx=(3, 0),
        )

        self._size_text = ctk.CTkLabel(tools, text="Brush size: 24 px", text_color=MUTED)
        self._size_text.pack(anchor="w")
        self._brush_size = ctk.CTkSlider(
            tools, from_=1, to=100, number_of_steps=99,
            command=lambda value: self._size_text.configure(text=f"Brush size: {round(value)} px"),
        )
        self._brush_size.set(24)
        self._brush_size.pack(fill="x", pady=(0, 8))
        ink = ctk.CTkFrame(tools, fg_color="transparent")
        ink.pack(fill="x", pady=(0, 10))
        button(ink, "Brush Color…", self._choose_brush_color).pack(side="left", fill="x", expand=True)
        self._ink_swatch = ctk.CTkFrame(ink, width=24, height=24, fg_color=self._brush_color, corner_radius=5)
        self._ink_swatch.pack(side="right", padx=(8, 0))

        self._background_text = ctk.CTkLabel(tools, text_color=MUTED)
        self._background_text.pack(anchor="w")
        fill = ctk.CTkFrame(tools, fg_color="transparent")
        fill.pack(fill="x", pady=(0, 6))
        button(fill, "White", lambda: self._set_background("#ffffff")).pack(side="left", fill="x", expand=True)
        button(fill, "Black", lambda: self._set_background("#000000")).pack(
            side="left", fill="x", expand=True, padx=4,
        )
        button(fill, "Custom…", self._choose_background).pack(side="left", fill="x", expand=True)
        self._update_background_text()

    def _build_actions(self) -> None:
        footer = ctk.CTkFrame(self, fg_color="transparent")
        footer.grid(row=1, column=0, columnspan=2, sticky="ew", padx=14, pady=(0, 14))
        self._status = ctk.CTkLabel(footer, text_color=MUTED, justify="left", anchor="w", wraplength=275)
        self._status.pack(side="left", fill="x", expand=True)
        ctk.CTkButton(footer, text="Apply Icon", command=self._apply, width=104).pack(side="right")
        button = IpaEditor._secondary_button
        button(footer, "Cancel", self.destroy).pack(side="right", padx=(0, 8))
        button(footer, "Reset", self._reset).pack(side="right", padx=(0, 8))
        self._undo_button = button(footer, "Undo", self._undo)
        self._undo_button.configure(state="disabled")
        self._undo_button.pack(side="right", padx=(0, 8))

    def _schedule_redraw(self) -> None:
        if self._redraw_id is None:
            self._redraw_id = self.after_idle(self._redraw)

    def _redraw(self) -> None:
        self._redraw_id = None
        available_w = max(1, self._canvas.winfo_width() - 24)
        available_h = max(1, self._canvas.winfo_height() - 24)
        scale = min(available_w / self._image.width, available_h / self._image.height)
        width = max(1, round(self._image.width * scale))
        height = max(1, round(self._image.height * scale))
        x = (self._canvas.winfo_width() - width) // 2
        y = (self._canvas.winfo_height() - height) // 2
        self._view = (x, y, width, height)
        resized = self._image.resize((width, height), Image.Resampling.BILINEAR)
        self._photo = ImageTk.PhotoImage(_flatten(resized, self._background), master=self._canvas)
        self._canvas.coords(self._canvas_image, x, y)
        self._canvas.itemconfigure(self._canvas_image, image=self._photo)
        self._draw_selection()

    def _update_status(self) -> None:
        width, height = self._image.size
        instructions = {
            "Crop": "Drag to crop",
            "Brush": "Drag to paint",
            "Eraser": "Drag to reveal the background",
        }
        self._status.configure(text=f"{width} × {height} · {instructions[self._tool.get()]}")

    def _switch_tool(self, _mode: str) -> None:
        self._trim_box = None
        self._draw_selection()
        self._update_status()

    def _image_point(self, event: Event) -> tuple[int, int]:
        x, y, width, height = self._view
        image_x = (event.x - x) * self._image.width // width
        image_y = (event.y - y) * self._image.height // height
        return (
            min(self._image.width - 1, max(0, image_x)),
            min(self._image.height - 1, max(0, image_y)),
        )

    def _pointer_down(self, event: Event) -> None:
        x, y, width, height = self._view
        if not (x <= event.x < x + width and y <= event.y < y + height):
            return
        self._trim_box = None
        point = self._image_point(event)
        self._start = self._last_point = point
        if self._tool.get() == "Crop":
            self._draw_selection()
        else:
            self._remember()
            self._stroke(point, point)

    def _pointer_move(self, event: Event) -> None:
        if self._last_point is None:
            return
        point = self._image_point(event)
        previous, self._last_point = self._last_point, point
        if self._tool.get() == "Crop":
            self._draw_selection()
        elif point != previous:
            self._stroke(previous, point)

    def _pointer_up(self, event: Event) -> None:
        if self._start is None:
            return
        self._pointer_move(event)
        box = self._drag_box()
        self._start = self._last_point = None
        if self._tool.get() == "Crop" and box is not None:
            left, top, right, bottom = box
            if right - left > 1 and bottom - top > 1:
                self._replace_image(self._image.crop(box))
        self._draw_selection()

    def _drag_box(self) -> tuple[int, int, int, int] | None:
        if self._start is None or self._last_point is None:
            return None
        x1, y1 = self._start
        x2, y2 = self._last_point
        return min(x1, x2), min(y1, y2), max(x1, x2) + 1, max(y1, y2) + 1

    def _draw_selection(self) -> None:
        self._canvas.delete("selection")
        box = self._drag_box() if self._tool.get() == "Crop" and self._start is not None else self._trim_box
        if box is None:
            return
        x1, y1, x2, y2 = box
        x, y, width, height = self._view
        sx, sy = width / self._image.width, height / self._image.height
        self._canvas.create_rectangle(
            x + x1 * sx, y + y1 * sy, x + x2 * sx, y + y2 * sy,
            outline="#3B83FF", dash=(5, 3), width=2, tags="selection",
        )

    def _stroke(self, start: tuple[int, int], point: tuple[int, int]) -> None:
        size = max(1, round(self._brush_size.get() * max(self._image.size) / OUTPUT_ICON_SIZE))
        fill = (0, 0, 0, 0) if self._tool.get() == "Eraser" else self._brush_color
        draw = ImageDraw.Draw(self._image)
        draw.line((start, point), fill=fill, width=size)
        x, y = point
        radius = size // 2
        draw.ellipse((x - radius, y - radius, x - radius + size - 1, y - radius + size - 1), fill=fill)
        self._schedule_redraw()

    def _preview_trim(self, tolerance: float) -> None:
        value = round(tolerance)
        self._tolerance_text.configure(text=f"Trim tolerance: {value}")
        self._trim_box = _trim_bounds(self._image, value)
        self._draw_selection()

    def _auto_trim(self) -> None:
        box = _trim_bounds(self._image, round(self._tolerance.get()))
        self._replace_image(_square_with_padding(self._image.crop(box)))

    def _transform(self, method: Image.Transpose) -> None:
        self._replace_image(self._image.transpose(method))

    def _choose_brush_color(self) -> None:
        _, color = colorchooser.askcolor(self._brush_color, parent=self, title="Brush color")
        if color:
            self._brush_color = color
            self._ink_swatch.configure(fg_color=color)

    def _choose_background(self) -> None:
        _, color = colorchooser.askcolor(self._background, parent=self, title="Background fill color")
        if color:
            self._set_background(color)

    def _set_background(self, color: str) -> None:
        if color != self._background:
            self._remember()
            self._background = color
            self._update_background_text()
            self._schedule_redraw()

    def _update_background_text(self) -> None:
        self._background_text.configure(text=f"Background fill: {self._background.upper()}")

    def _remember(self) -> None:
        self._history.append((self._image.copy(), self._background))
        if len(self._history) > UNDO_LIMIT:
            del self._history[0]
        self._undo_button.configure(state="normal")

    def _undo(self) -> None:
        if not self._history:
            return
        self._image, self._background = self._history.pop()
        self._undo_button.configure(state="normal" if self._history else "disabled")
        self._image_changed()

    def _reset(self) -> None:
        self._remember()
        self._image = self._original.copy()
        self._background = "#ffffff"
        self._image_changed()

    def _replace_image(self, image: Image.Image) -> None:
        self._remember()
        self._image = image
        self._image_changed()

    def _image_changed(self) -> None:
        self._start = self._last_point = None
        self._trim_box = None
        self._update_background_text()
        self._update_status()
        self._schedule_redraw()

    def _apply(self) -> None:
        square = _square_with_padding(self._image)
        icon = _flatten(square, self._background).resize((OUTPUT_ICON_SIZE,) * 2, Image.Resampling.LANCZOS)
        if self._on_apply(self, icon):
            self.destroy()

    def destroy(self) -> None:
        if self._redraw_id is not None:
            self.after_cancel(self._redraw_id)
        super().destroy()


def main() -> None:
    ctk.set_appearance_mode("Dark")
    IpaEditor().mainloop()


if __name__ == "__main__":
    main()
