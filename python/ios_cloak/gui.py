"""Qt desktop interface for inspecting and patching IPA archives."""

from __future__ import annotations

import os
import re
import sys
from contextlib import suppress
from dataclasses import dataclass, replace
from functools import cache, partial
from io import BytesIO
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
from threading import Event
from typing import Callable

from PIL import Image, ImageChops, ImageDraw, ImageOps
from PySide6.QtCore import (
    QEvent, QObject, QPointF, QRectF, QRunnable, QSettings, QSignalBlocker, QSize, Qt, QThreadPool, Signal, Slot,
)
from PySide6.QtGui import (
    QCloseEvent, QColor, QIcon, QImage, QKeySequence, QMouseEvent, QPainter,
    QPainterPath, QPalette, QPen, QPixmap, QShortcut,
)
from PySide6.QtWidgets import (
    QApplication, QCheckBox, QColorDialog, QComboBox, QDialog, QDialogButtonBox, QFileDialog, QFormLayout,
    QGroupBox, QHBoxLayout, QLabel, QLineEdit, QListWidget, QListWidgetItem, QMainWindow,
    QMessageBox, QPlainTextEdit, QProgressBar, QPushButton, QScrollArea, QSlider,
    QSizePolicy, QStyle, QStyleFactory, QVBoxLayout, QWidget,
)

from ios_cloak.appstore import AppStoreApp, search_app_store, download_artwork
from ios_cloak.asset_catalog import IconCatalog, NativeIcon
from ios_cloak.core import (
    IpaError, IpaMetadata, PatchOptions, PatchResult, inspect_ipa, patch_ipa, prepare_preset_icon,
    prepare_template_icon,
    register_optional_image_plugins,
)
from ios_cloak.preset import (
    Preset, PresetError, delete_named_preset, icon_file_to_png, list_saved_presets,
    load_preset, new_preset, resolve_bundle_id, save_named_preset, save_preset,
)


IPA_FILTER = "iOS app archives (*.ipa *.IPA);;All files (*)"
ICON_FILTER = (
    "Images (*.png *.jpg *.jpeg *.webp *.avif *.heic *.heif *.jxl *.tif *.tiff *.bmp *.gif *.ico);;All files (*)"
)
PRESET_IMPORT_FILTER = "Cloak presets (*.cloakpreset *.json);;All files (*)"
PRESET_EXPORT_FILTER = "Cloak presets (*.cloakpreset)"
COUNTRIES = ("US", "DE", "GB", "FR", "JP", "CA", "AU")
ICON_SIZE = 1024
EDITOR_IMAGE_LIMIT = 2048
UNDO_LIMIT = 12
EDIT_FIELDS = (
    ("app_name", "App Name"),
    ("bundle_id", "Bundle ID"),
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
METADATA_FIELDS = (
    *EDIT_FIELDS,
    ("plugins_count", "PlugIns"),
    ("watch_count", "Watch apps"),
    ("has_assets_car", "Assets.car"),
)

Progress = Callable[[int, str], None]
Box = tuple[int, int, int, int]
Point = tuple[int, int]


@cache
def _register_icon_plugins() -> None:
    register_optional_image_plugins()
    if ".avif" not in Image.registered_extensions():
        with suppress(ImportError):
            import pillow_avif  # noqa: F401 - registers the Pillow opener


def _read_icon(source: Path | BytesIO, max_size: int | None = None) -> Image.Image:
    _register_icon_plugins()
    with Image.open(source) as image:
        if max_size is not None:
            image.thumbnail((max_size, max_size), Image.Resampling.LANCZOS)
        return ImageOps.exif_transpose(image).convert("RGBA")


def _flatten(image: Image.Image, background: str) -> Image.Image:
    if image.mode == "RGB":
        return image
    flat = Image.new("RGBA", image.size, background)
    flat.alpha_composite(image)
    return flat.convert("RGB")


def _preview(image: Image.Image) -> Image.Image:
    return ImageOps.fit(_flatten(image, "white"), (192, 192), method=Image.Resampling.LANCZOS)


def _inspect_with_preview(path: Path) -> tuple[IpaMetadata, Image.Image | None]:
    metadata = inspect_ipa(path)
    preview = None
    if metadata.icon_bytes is not None:
        try:
            preview = _preview(_read_icon(BytesIO(metadata.icon_bytes), 512))
        except (OSError, ValueError, Image.DecompressionBombError):
            # A preview failure should not hide usable archive metadata.
            pass
    return metadata, preview


def _next_clone_id(bundle_id: str) -> str:
    match = re.search(r"\.clone([0-9]*)$", bundle_id)
    if match is None:
        return f"{bundle_id}.clone"
    return f"{bundle_id[:match.start()]}.clone{int(match[1] or '1') + 1}"


def _qimage(image: Image.Image) -> QImage:
    rgba = image.convert("RGBA")
    raw = rgba.tobytes()
    return QImage(raw, rgba.width, rgba.height, rgba.width * 4, QImage.Format.Format_RGBA8888).copy()


def _squircle(rect: QRectF) -> QPainterPath:
    def point(x: float, y: float) -> QPointF:
        return QPointF(rect.x() + x * rect.width(), rect.y() + y * rect.height())

    path = QPainterPath(point(0.5, 0))
    path.cubicTo(point(0.92, 0), point(1, 0.08), point(1, 0.5))
    path.cubicTo(point(1, 0.92), point(0.92, 1), point(0.5, 1))
    path.cubicTo(point(0.08, 1), point(0, 0.92), point(0, 0.5))
    path.cubicTo(point(0, 0.08), point(0.08, 0), point(0.5, 0))
    path.closeSubpath()
    return path


def _paint_icon(painter: QPainter, rect: QRectF, image: QImage) -> None:
    painter.setRenderHint(QPainter.RenderHint.Antialiasing)
    painter.setRenderHint(QPainter.RenderHint.SmoothPixmapTransform)
    painter.setClipPath(_squircle(rect))
    painter.drawImage(rect, image)
    painter.setClipping(False)


def _thumbnail(image: Image.Image) -> QIcon:
    canvas = QPixmap(96, 96)
    canvas.fill(Qt.GlobalColor.transparent)
    canvas.setDevicePixelRatio(2)
    painter = QPainter(canvas)
    _paint_icon(painter, QRectF(0, 0, 48, 48), _qimage(image))
    painter.end()
    return QIcon(canvas)


def _text(value: str = "", *, wrap: bool = False) -> QLabel:
    label = QLabel(value)
    label.setTextFormat(Qt.TextFormat.PlainText)
    label.setWordWrap(wrap)
    return label


def _mix_color(background: QColor, foreground: QColor, amount: float) -> QColor:
    return QColor(*(
        round(base + (accent - base) * amount)
        for base, accent in zip(background.getRgb()[:3], foreground.getRgb()[:3])
    ))


class IconPreview(QWidget):
    def __init__(self) -> None:
        super().__init__()
        self.setFixedSize(76, 76)
        self._image = QImage()

    def set_image(self, image: Image.Image | None) -> None:
        self._image = _qimage(image) if image is not None else QImage()
        self.update()

    def paintEvent(self, _event) -> None:
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        rect = QRectF(self.rect()).adjusted(1, 1, -1, -1)
        shape = _squircle(rect)
        palette = self.palette()
        background = palette.color(QPalette.ColorRole.Window)
        foreground = palette.color(QPalette.ColorRole.WindowText)
        empty = self._image.isNull()
        if empty:
            painter.fillPath(shape, _mix_color(background, foreground, 0.08))
            painter.setPen(foreground)
            painter.drawText(rect, Qt.AlignmentFlag.AlignCenter, "No icon")
        else:
            _paint_icon(painter, rect, self._image)
        painter.setPen(QPen(_mix_color(background, foreground, 0.44 if empty else 0.32), 1.5))
        painter.drawPath(shape)


class _JobSignals(QObject):
    done = Signal(object)
    failed = Signal(str)
    progress = Signal(int, str)

    def __init__(self, parent: QObject, success: Callable, failure: Callable, progress: Progress | None) -> None:
        super().__init__(parent)
        self._success = success
        self._failure = failure
        self._progress = progress
        self.done.connect(self._deliver, Qt.ConnectionType.QueuedConnection)
        self.failed.connect(self._deliver_error, Qt.ConnectionType.QueuedConnection)
        self.progress.connect(self._deliver_progress, Qt.ConnectionType.QueuedConnection)

    @Slot(object)
    def _deliver(self, result: object) -> None:
        try:
            self._success(result)
        finally:
            self.deleteLater()

    @Slot(str)
    def _deliver_error(self, message: str) -> None:
        try:
            self._failure(message)
        finally:
            self.deleteLater()

    @Slot(int, str)
    def _deliver_progress(self, percent: int, message: str) -> None:
        if self._progress is not None:
            self._progress(percent, message)


class _Worker(QRunnable):
    def __init__(self, work: Callable[[Progress], object], signals: _JobSignals) -> None:
        super().__init__()
        self._work = work
        self._signals = signals

    def run(self) -> None:
        try:
            result = self._work(self._signals.progress.emit)
        except Exception as exc:
            self._signals.failed.emit(str(exc) or type(exc).__name__)
        else:
            self._signals.done.emit(result)


class _Jobs(QObject):
    def __init__(self, parent: QObject) -> None:
        super().__init__(parent)
        self._pool = QThreadPool(self)
        self._thumbnails = QThreadPool(self)
        self._thumbnails.setMaxThreadCount(3)

    def start(
        self, work: Callable[[Progress], object], success: Callable, failure: Callable,
        progress: Progress | None = None, *, thumbnail: bool = False,
    ) -> None:
        pool = self._thumbnails if thumbnail else self._pool
        pool.start(_Worker(work, _JobSignals(self, success, failure, progress)))


@dataclass
class _CopySource:
    title: str
    name: str
    values: dict[str, str | bool]
    preview: Image.Image | None
    notes: tuple[str, ...] = ()


class CopySettingsDialog(QDialog):
    def __init__(self, parent: QWidget, source: _CopySource) -> None:
        super().__init__(parent)
        self.setWindowTitle(source.title)
        self.setMinimumWidth(440)
        layout = QVBoxLayout(self)
        overview = QHBoxLayout()
        icon = IconPreview()
        icon.set_image(source.preview)
        overview.addWidget(icon)
        details = QVBoxLayout()
        details.addWidget(_text(source.name, wrap=True))
        for note in source.notes:
            details.addWidget(_text(note, wrap=True))
        overview.addLayout(details, 1)
        layout.addLayout(overview)

        box = QGroupBox("Settings to copy")
        form = QFormLayout(box)
        self.fields: dict[str, QCheckBox] = {}
        self.suffix = QCheckBox("Append .clone suffix")
        self.suffix.setEnabled(False)
        titles = dict(EDIT_FIELDS, icon="App Icon", enable_file_sharing="Files app sharing")
        for key, value in source.values.items():
            choice = QCheckBox(titles[key])
            choice.setEnabled(key != "icon" or bool(value))
            choice.toggled.connect(self._update_choices)
            self.fields[key] = choice
            if key == "icon":
                value = value if isinstance(value, str) and value else ("Available" if value else "Unavailable")
            elif isinstance(value, bool):
                value = "On" if value else "Off"
            form.addRow(choice, _text(value or "—", wrap=True))
            if key == "bundle_id":
                self.suffix.setProperty("hasBundleId", bool(source.values[key]))
                form.addRow("", self.suffix)
        layout.addWidget(box)

        actions = QHBoxLayout()
        actions.addStretch()
        cancel = QPushButton("Cancel")
        cancel.clicked.connect(self.reject)
        actions.addWidget(cancel)
        self.copy = QPushButton("Copy Selected")
        self.copy.setDefault(True)
        self.copy.setEnabled(False)
        self.copy.clicked.connect(self.accept)
        actions.addWidget(self.copy)
        layout.addLayout(actions)

    def _update_choices(self) -> None:
        bundle = self.fields.get("bundle_id")
        self.suffix.setEnabled(bool(bundle and bundle.isChecked() and self.suffix.property("hasBundleId")))
        self.copy.setEnabled(any(choice.isChecked() for choice in self.fields.values()))

    def selection(self) -> set[str]:
        return {key for key, choice in self.fields.items() if choice.isChecked()}


class SavePresetDialog(QDialog):
    def __init__(
        self, parent: QWidget, bundle_id: str | None, source_id: str, replacement_icon: Path | None,
        *, icon_catalog: IconCatalog | None = None,
    ) -> None:
        super().__init__(parent)
        self.setWindowTitle("Save Preset")
        self.setMinimumWidth(410)
        layout = QFormLayout(self)
        self.name = QLineEdit()
        layout.addRow("Preset name", self.name)
        self.bundle_mode = QComboBox()
        self.bundle_mode.addItem("Exact Bundle ID", False)
        self.bundle_mode.addItem("Relative suffix", True)
        layout.addRow("Bundle ID", self.bundle_mode)
        self.exact_id = _text(bundle_id or "Keep the app’s Bundle ID", wrap=True)
        layout.addRow("", self.exact_id)
        self.suffix = QLineEdit()
        self.suffix.setAccessibleName("Bundle ID suffix")
        self.suffix.setPlaceholderText(".clone")
        relative = ".clone"
        if bundle_id and source_id and bundle_id.startswith(source_id + "."):
            relative = bundle_id[len(source_id):]
        self.suffix.setText(relative)
        layout.addRow("", self.suffix)
        self.suffix_hint = _text("Use dot-separated letters, digits, or hyphens.", wrap=True)
        layout.addRow("", self.suffix_hint)
        self.include_icon = QCheckBox(
            "Include icon and its iOS appearances" if icon_catalog else "Include current replacement icon"
        )
        has_icon = replacement_icon is not None or icon_catalog is not None
        self.include_icon.setEnabled(has_icon)
        self.include_icon.setChecked(has_icon)
        layout.addRow(self.include_icon)

        buttons = QDialogButtonBox(QDialogButtonBox.StandardButton.Save | QDialogButtonBox.StandardButton.Cancel)
        buttons.accepted.connect(self.accept)
        buttons.rejected.connect(self.reject)
        layout.addRow(buttons)
        self._save = buttons.button(QDialogButtonBox.StandardButton.Save)
        self.name.textChanged.connect(self._sync_controls)
        self.suffix.textChanged.connect(self._sync_controls)
        self.bundle_mode.currentIndexChanged.connect(self._sync_controls)
        self._sync_controls()

    def _sync_controls(self) -> None:
        relative = bool(self.bundle_mode.currentData())
        valid_suffix = bool(re.fullmatch(r"\.?[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*", self.suffix.text().strip()))
        self.exact_id.setVisible(not relative)
        self.suffix.setVisible(relative)
        self.suffix_hint.setVisible(relative and not valid_suffix)
        self._save.setEnabled(bool(self.name.text().strip() and (not relative or valid_suffix)))

    def bundle_suffix(self) -> str | None:
        return self.suffix.text().strip() if self.bundle_mode.currentData() else None


class AppStoreDialog(QDialog):
    def __init__(self, parent: QWidget, jobs: _Jobs) -> None:
        super().__init__(parent)
        self.setWindowTitle("Search App Store")
        self.resize(660, 480)
        self._jobs = jobs
        self._request = Event()
        self.finished.connect(lambda _result: self._request.set())
        self.selection: tuple[AppStoreApp, Image.Image | None] | None = None
        self._previews: dict[int, Image.Image] = {}

        layout = QVBoxLayout(self)
        search_bar = QHBoxLayout()
        self.query = QLineEdit()
        self.query.setPlaceholderText("App name or keyword")
        self.query.setAccessibleName("App Store search")
        self.query.returnPressed.connect(self._start_search)
        search_bar.addWidget(self.query, 1)
        self.country = QComboBox()
        self.country.addItems(COUNTRIES)
        self.country.setAccessibleName("App Store country")
        search_bar.addWidget(self.country)
        self.search_button = QPushButton("Search")
        self.search_button.setDefault(True)
        self.search_button.clicked.connect(self._start_search)
        search_bar.addWidget(self.search_button)
        layout.addLayout(search_bar)
        self.status = _text("Search by app name or keyword.")
        layout.addWidget(self.status)
        self.list = QListWidget()
        self.list.setIconSize(QSize(48, 48))
        self.list.setWordWrap(True)
        self.list.itemSelectionChanged.connect(lambda: self.use_button.setEnabled(self.list.currentItem() is not None))
        self.list.itemActivated.connect(lambda _item: self._choose())
        layout.addWidget(self.list, 1)

        actions = QHBoxLayout()
        actions.addStretch()
        close = QPushButton("Cancel")
        close.clicked.connect(self.reject)
        close.setAutoDefault(False)
        actions.addWidget(close)
        self.use_button = QPushButton("Choose App…")
        self.use_button.setAutoDefault(False)
        self.use_button.setEnabled(False)
        self.use_button.clicked.connect(self._choose)
        actions.addWidget(self.use_button)
        layout.addLayout(actions)

    def _start_search(self) -> None:
        query = self.query.text().strip()
        if not query or not self.search_button.isEnabled():
            return
        country = self.country.currentText()
        self._request.set()
        request = self._request = Event()
        self.list.clear()
        self._previews.clear()
        self.status.setText("Searching App Store…")
        self.search_button.setEnabled(False)
        self._jobs.start(
            lambda _report: search_app_store(query, country),
            partial(self._show_results, request),
            partial(self._search_error, request),
        )

    def _search_error(self, request: Event, message: str) -> None:
        if not request.is_set():
            self.status.setText(message)
            self.search_button.setEnabled(True)

    def _show_results(self, request: Event, apps: list[AppStoreApp]) -> None:
        if request.is_set():
            return
        self.search_button.setEnabled(True)
        self.status.setText(f"{len(apps)} results" if apps else "No apps found.")
        placeholder = self.style().standardIcon(QStyle.StandardPixmap.SP_FileIcon)
        for row, app in enumerate(apps):
            details = " · ".join(value for value in (app.bundle_id, app.seller_name, app.version) if value)
            item = QListWidgetItem(placeholder, f"{app.app_name}\n{details}")
            item.setData(Qt.ItemDataRole.UserRole, app)
            item.setSizeHint(QSize(0, 58))
            self.list.addItem(item)
            url = app.artwork_thumb_url or app.artwork_url
            if url:
                self._jobs.start(
                    lambda _report, url=url: _fetch_thumbnail(request, url),
                    partial(self._show_thumbnail, request, row),
                    lambda _message: None,
                    thumbnail=True,
                )

    def _show_thumbnail(self, request: Event, row: int, preview: Image.Image | None) -> None:
        if not request.is_set() and preview is not None:
            self._previews[row] = preview
            self.list.item(row).setIcon(_thumbnail(preview))

    def _choose(self) -> None:
        item = self.list.currentItem()
        if item is not None:
            self.selection = item.data(Qt.ItemDataRole.UserRole), self._previews.get(self.list.currentRow())
            self.accept()


def _fetch_thumbnail(request: Event, url: str) -> Image.Image | None:
    if request.is_set():
        return None
    return _preview(_read_icon(BytesIO(download_artwork(url)), 192))


def _square_with_padding(image: Image.Image) -> Image.Image:
    side = max(image.size)
    square = Image.new("RGBA", (side, side))
    square.paste(image, ((side - image.width) // 2, (side - image.height) // 2))
    return square


def _trim_bounds(image: Image.Image, tolerance: int) -> Box:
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
            delta = ImageChops.difference(rgb, Image.new("RGB", rgb.size, sample))
            red, green, blue = delta.split()
            return ImageChops.lighter(red, ImageChops.lighter(green, blue)).point(threshold).getbbox() or full
    return full


class IconCanvas(QWidget):
    changed = Signal()

    def __init__(self, image: Image.Image) -> None:
        super().__init__()
        self.setMinimumSize(250, 250)
        self.setCursor(Qt.CursorShape.CrossCursor)
        self.image = image.copy()
        self._original = image
        self.background = "#ffffff"
        self.ink = "#2856b8"
        self.brush_size = 24
        self.tool = "Crop"
        self._history: list[tuple[Image.Image, str]] = []
        self._start: Point | None = None
        self._last_point: Point | None = None
        self._trim_box: Box | None = None
        self._paint_image = QImage()

    def _view(self) -> QRectF:
        scale = max(0.01, min((self.width() - 24) / self.image.width, (self.height() - 24) / self.image.height))
        width, height = self.image.width * scale, self.image.height * scale
        return QRectF((self.width() - width) / 2, (self.height() - height) / 2, width, height)

    def paintEvent(self, _event) -> None:
        if self._paint_image.isNull():
            self._paint_image = _qimage(self.image)
        painter = QPainter(self)
        painter.fillRect(self.rect(), self.palette().brush(QPalette.ColorRole.Base))
        view = self._view()
        painter.fillRect(view, QColor(self.background))
        painter.setRenderHint(QPainter.RenderHint.SmoothPixmapTransform)
        painter.drawImage(view, self._paint_image)
        box = self._drag_box() if self.tool == "Crop" and self._start is not None else self._trim_box
        if box is not None:
            left, top, right, bottom = box
            sx, sy = view.width() / self.image.width, view.height() / self.image.height
            bounds = QRectF(view.x() + left * sx, view.y() + top * sy, (right - left) * sx, (bottom - top) * sy)
            painter.setPen(QPen(Qt.GlobalColor.white, 1, Qt.PenStyle.SolidLine))
            painter.drawRect(bounds)
            painter.setPen(QPen(Qt.GlobalColor.black, 1, Qt.PenStyle.DashLine))
            painter.drawRect(bounds)

    def _image_point(self, position: QPointF) -> Point:
        view = self._view()
        x = int((position.x() - view.x()) * self.image.width / view.width())
        y = int((position.y() - view.y()) * self.image.height / view.height())
        return min(self.image.width - 1, max(0, x)), min(self.image.height - 1, max(0, y))

    def mousePressEvent(self, event: QMouseEvent) -> None:
        if event.button() != Qt.MouseButton.LeftButton or not self._view().contains(event.position()):
            return
        self._trim_box = None
        point = self._image_point(event.position())
        self._start = self._last_point = point
        if self.tool == "Crop":
            self.update()
        else:
            self._remember()
            self._stroke(point, point)
            self.changed.emit()

    def mouseMoveEvent(self, event: QMouseEvent) -> None:
        if self._last_point is None:
            return
        point = self._image_point(event.position())
        previous, self._last_point = self._last_point, point
        if self.tool == "Crop":
            self.update()
        elif point != previous:
            self._stroke(previous, point)

    def mouseReleaseEvent(self, event: QMouseEvent) -> None:
        if event.button() != Qt.MouseButton.LeftButton or self._start is None:
            return
        self.mouseMoveEvent(event)
        box = self._drag_box()
        self._start = self._last_point = None
        if self.tool == "Crop" and box is not None:
            left, top, right, bottom = box
            if right - left > 1 and bottom - top > 1:
                self._replace(self.image.crop(box))
        self.update()

    def _drag_box(self) -> Box | None:
        if self._start is None or self._last_point is None:
            return None
        x1, y1 = self._start
        x2, y2 = self._last_point
        return min(x1, x2), min(y1, y2), max(x1, x2) + 1, max(y1, y2) + 1

    def _stroke(self, start: Point, point: Point) -> None:
        size = max(1, round(self.brush_size * max(self.image.size) / ICON_SIZE))
        fill = (0, 0, 0, 0) if self.tool == "Eraser" else self.ink
        draw = ImageDraw.Draw(self.image)
        draw.line((start, point), fill=fill, width=size)
        x, y = point
        radius = size // 2
        draw.ellipse((x - radius, y - radius, x - radius + size - 1, y - radius + size - 1), fill=fill)
        self._paint_image = QImage()
        self.update()

    def set_tool(self, tool: str) -> None:
        self.tool = tool
        self._start = self._last_point = None
        self._trim_box = None
        self.update()
        self.changed.emit()

    def preview_trim(self, tolerance: int) -> None:
        self._trim_box = _trim_bounds(self.image, tolerance)
        self.update()

    def auto_trim(self, tolerance: int) -> None:
        cropped = self.image.crop(_trim_bounds(self.image, tolerance))
        self._replace(_square_with_padding(cropped))

    def transform(self, method: Image.Transpose) -> None:
        self._replace(self.image.transpose(method))

    def set_background(self, color: str) -> None:
        if color != self.background:
            self._remember()
            self.background = color
            self.update()
            self.changed.emit()

    def _remember(self) -> None:
        self._history.append((self.image.copy(), self.background))
        if len(self._history) > UNDO_LIMIT:
            del self._history[0]

    def _image_changed(self) -> None:
        self._start = self._last_point = None
        self._trim_box = None
        self._paint_image = QImage()
        self.update()
        self.changed.emit()

    def _replace(self, image: Image.Image) -> None:
        self._remember()
        self.image = image
        self._image_changed()

    def can_undo(self) -> bool:
        return bool(self._history)

    def undo(self) -> None:
        if self._history:
            self.image, self.background = self._history.pop()
            self._image_changed()

    def reset(self) -> None:
        self._remember()
        self.image = self._original.copy()
        self.background = "#ffffff"
        self._image_changed()

    def export(self) -> Image.Image:
        square = _square_with_padding(self.image)
        return _flatten(square, self.background).resize((ICON_SIZE, ICON_SIZE), Image.Resampling.LANCZOS)


def _button(text: str, action: Callable) -> QPushButton:
    button = QPushButton(text)
    button.clicked.connect(action)
    return button


def _png_bytes(image: Image.Image) -> bytes:
    with BytesIO() as data:
        image.save(data, format="PNG")
        return data.getvalue()


class IconEditorDialog(QDialog):
    def __init__(self, parent: QWidget, image: Image.Image) -> None:
        super().__init__(parent)
        self.setWindowTitle("Edit Icon")
        self.resize(880, 630)
        layout = QVBoxLayout(self)
        panel = QHBoxLayout()
        layout.addLayout(panel, 1)
        self.canvas = IconCanvas(image)
        panel.addWidget(self.canvas, 1)

        tools = QWidget()
        tools.setMinimumWidth(210)
        sidebar = QVBoxLayout(tools)
        tool = QComboBox()
        tool.addItems(("Crop", "Brush", "Eraser"))
        tool.currentTextChanged.connect(self.canvas.set_tool)
        toolbox = QFormLayout()
        toolbox.addRow("Tool", tool)
        sidebar.addLayout(toolbox)

        self.tolerance_label = _text()
        sidebar.addWidget(self.tolerance_label)
        self.tolerance = QSlider(Qt.Orientation.Horizontal)
        self.tolerance.setRange(0, 100)
        self.tolerance.setValue(20)
        self.tolerance.setAccessibleName("Trim tolerance")
        self.tolerance.valueChanged.connect(self._preview_trim)
        self.tolerance_label.setText("Trim tolerance: 20")
        sidebar.addWidget(self.tolerance)
        sidebar.addWidget(_button("Auto-Trim to Square", lambda: self.canvas.auto_trim(self.tolerance.value())))
        sidebar.addWidget(_button("Rotate 90°", partial(self.canvas.transform, Image.Transpose.ROTATE_270)))
        flips = QHBoxLayout()
        flips.addWidget(_button("Flip H", partial(self.canvas.transform, Image.Transpose.FLIP_LEFT_RIGHT)))
        flips.addWidget(_button("Flip V", partial(self.canvas.transform, Image.Transpose.FLIP_TOP_BOTTOM)))
        sidebar.addLayout(flips)

        self.brush_label = _text("Brush size: 24 px")
        sidebar.addWidget(self.brush_label)
        brush = QSlider(Qt.Orientation.Horizontal)
        brush.setRange(1, 100)
        brush.setValue(24)
        brush.setAccessibleName("Brush size")
        brush.valueChanged.connect(self._set_brush_size)
        sidebar.addWidget(brush)
        self.brush_color = _button("Brush Color…", self._choose_brush_color)
        sidebar.addWidget(self.brush_color)

        self.background_label = _text()
        sidebar.addWidget(self.background_label)
        fills = QHBoxLayout()
        fills.addWidget(_button("White", partial(self.canvas.set_background, "#ffffff")))
        fills.addWidget(_button("Black", partial(self.canvas.set_background, "#000000")))
        fills.addWidget(_button("Custom…", self._choose_background))
        sidebar.addLayout(fills)
        sidebar.addStretch()
        panel.addWidget(tools)

        actions = QHBoxLayout()
        self.status = _text(wrap=True)
        actions.addWidget(self.status, 1)
        self.undo = _button("Undo", self.canvas.undo)
        actions.addWidget(self.undo)
        actions.addWidget(_button("Reset", self.canvas.reset))
        actions.addWidget(_button("Cancel", self.reject))
        apply = _button("Apply Icon", self.accept)
        apply.setDefault(True)
        actions.addWidget(apply)
        layout.addLayout(actions)

        shortcut = QShortcut(QKeySequence(QKeySequence.StandardKey.Undo), self)
        shortcut.activated.connect(self.canvas.undo)
        self.canvas.changed.connect(self._sync_controls)
        self._sync_controls()
        self._set_brush_color(self.canvas.ink)

    def _sync_controls(self) -> None:
        self.undo.setEnabled(self.canvas.can_undo())
        width, height = self.canvas.image.size
        hint = {"Crop": "Drag to crop", "Brush": "Drag to paint", "Eraser": "Drag to reveal the background"}
        self.status.setText(f"{width} × {height} · {hint[self.canvas.tool]}")
        self.background_label.setText(f"Background fill: {self.canvas.background.upper()}")

    def _preview_trim(self, value: int) -> None:
        self.tolerance_label.setText(f"Trim tolerance: {value}")
        self.canvas.preview_trim(value)

    def _set_brush_size(self, size: int) -> None:
        self.canvas.brush_size = size
        self.brush_label.setText(f"Brush size: {size} px")

    def _set_brush_color(self, color: str) -> None:
        self.canvas.ink = color
        swatch = QPixmap(14, 14)
        swatch.fill(QColor(color))
        self.brush_color.setIcon(QIcon(swatch))

    def _choose_brush_color(self) -> None:
        color = QColorDialog.getColor(QColor(self.canvas.ink), self, "Brush color")
        if color.isValid():
            self._set_brush_color(color.name())

    def _choose_background(self) -> None:
        color = QColorDialog.getColor(QColor(self.canvas.background), self, "Background fill color")
        if color.isValid():
            self.canvas.set_background(color.name())


def _configured_system_style() -> str:
    if not sys.platform.startswith("linux"):
        return ""
    override = os.environ.get("QT_STYLE_OVERRIDE", "").strip()
    if override:
        return override
    platform_theme = os.environ.get("QT_QPA_PLATFORMTHEME", "").partition(":")[0].strip().casefold()
    if platform_theme and platform_theme != "qt6ct":
        return ""
    config_dir = Path(os.environ.get("XDG_CONFIG_HOME", ""))
    if not config_dir.is_absolute():
        config_dir = Path.home() / ".config"
    settings = QSettings(str(config_dir / "qt6ct" / "qt6ct.conf"), QSettings.Format.IniFormat)
    style = settings.value("Appearance/style")
    return style.strip() if isinstance(style, str) else ""


def _apply_theme(app: QApplication, theme: str, previous: str, native_style: str) -> None:
    hints = app.styleHints()
    schemes = {"System": Qt.ColorScheme.Unknown, "Light": Qt.ColorScheme.Light, "Dark": Qt.ColorScheme.Dark}
    if theme == "System":
        if previous != "System":
            # Clear the override while Fusion is still active so the restored style can polish its own palette.
            app.setPalette(QPalette())
            if hasattr(hints, "setColorScheme"):
                hints.setColorScheme(schemes[theme])
        available = {name.casefold(): name for name in QStyleFactory.keys()}
        configured = _configured_system_style().casefold()
        for key in (available.get(configured), available.get(native_style.casefold())):
            if key and (app.style().name().casefold() == key.casefold() or app.setStyle(key) is not None):
                break
        return

    if app.style().name().casefold() != "fusion":
        app.setStyle("Fusion")
    if hasattr(hints, "setColorScheme"):
        hints.setColorScheme(schemes[theme])
    palette = app.style().standardPalette()
    dark = theme == "Dark"
    roles = QPalette.ColorRole
    colors = {
        roles.Window: ("#f2f3f5", "#24262a"),
        roles.WindowText: ("#202124", "#edf0f3"),
        roles.Base: ("#ffffff", "#191b1e"),
        roles.AlternateBase: ("#ebedf0", "#2c2f34"),
        roles.ToolTipBase: ("#ffffff", "#2c2f34"),
        roles.ToolTipText: ("#202124", "#edf0f3"),
        roles.Text: ("#202124", "#edf0f3"),
        roles.Button: ("#edf0f3", "#35383e"),
        roles.ButtonText: ("#202124", "#edf0f3"),
        roles.BrightText: ("#202124", "#ffffff"),
        roles.Highlight: ("#2259a9", "#84aaf2"),
        roles.HighlightedText: ("#ffffff", "#171b24"),
        roles.PlaceholderText: ("#626871", "#adb3bd"),
        roles.Link: ("#2259a9", "#a9c5ff"),
    }
    for role, pair in colors.items():
        palette.setColor(role, QColor(pair[dark]))
    for role in (roles.WindowText, roles.Text, roles.ButtonText, roles.PlaceholderText):
        palette.setColor(QPalette.ColorGroup.Disabled, role, QColor("#90949c" if dark else "#747982"))
    app.setPalette(palette)


class IpaEditor(QMainWindow):
    def __init__(self) -> None:
        super().__init__()
        self.setWindowTitle("iOS Cloak")
        self.resize(1040, 840)
        self.setMinimumSize(880, 640)
        self._jobs = _Jobs(self)
        self._busy = False
        self._ipa_path: Path | None = None
        self._metadata: IpaMetadata | None = None
        self._icon_path: Path | None = None
        self._native_icon: NativeIcon | None = None
        self._portable_icon: IconCatalog | None = None
        self._icon_temp: TemporaryDirectory | None = None
        self._native_style = QApplication.style().name()
        self._theme = "System"
        self._set_theme("System")

        root = QWidget()
        self.setCentralWidget(root)
        layout = QVBoxLayout(root)
        layout.setContentsMargins(18, 14, 18, 14)
        layout.setSpacing(12)

        heading = QHBoxLayout()
        title = _text("iOS Cloak")
        font = title.font()
        font.setPointSizeF(max(20, font.pointSizeF() * 1.65))
        font.setBold(True)
        title.setFont(font)
        heading.addWidget(title)
        heading.addStretch()
        theme = QComboBox()
        theme.addItems(("System", "Light", "Dark"))
        theme.currentTextChanged.connect(self._set_theme)
        theme_label = _text("Theme")
        theme_label.setBuddy(theme)
        heading.addWidget(theme_label)
        heading.addWidget(theme)
        layout.addLayout(heading)
        self._build_presets(layout)

        scroll = QScrollArea()
        scroll.setWidgetResizable(True)
        scroll.setFrameShape(QScrollArea.Shape.NoFrame)
        scroll.setHorizontalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAlwaysOff)
        columns = QWidget()
        workspace = QHBoxLayout(columns)
        workspace.setContentsMargins(0, 0, 14, 0)
        workspace.setSpacing(12)
        left = QVBoxLayout()
        right = QVBoxLayout()
        left.setSpacing(8)
        right.setSpacing(8)
        workspace.addLayout(left, 1)
        workspace.addLayout(right, 1)
        self._build_source(left)
        self._build_log(left)
        self._build_identity(right)
        self._build_icon_picker(right)
        self._build_options(right)
        right.addStretch()
        scroll.setWidget(columns)
        layout.addWidget(scroll, 1)
        self._build_footer(layout)
        self._refresh_presets()
        self._sync_checkbox_theme()

    def changeEvent(self, event: QEvent) -> None:
        super().changeEvent(event)
        if event.type() == QEvent.Type.PaletteChange:
            self._sync_checkbox_theme()

    def _set_theme(self, theme: str) -> None:
        previous, self._theme = self._theme, theme
        if self.styleSheet():
            self.setStyleSheet("")
        _apply_theme(QApplication.instance(), theme, previous, self._native_style)
        self._sync_checkbox_theme()

    def _sync_checkbox_theme(self) -> None:
        palette = self.palette()
        background = palette.color(QPalette.ColorRole.Window)
        stylesheet = ""
        if getattr(self, "_theme", "System") == "Dark" and background.lightness() < 128:
            foreground = palette.color(QPalette.ColorGroup.Active, QPalette.ColorRole.WindowText)
            border = _mix_color(background, foreground, 0.56).name()
            disabled_border = _mix_color(background, foreground, 0.40).name()
            fill = palette.color(QPalette.ColorRole.Base).name()
            stylesheet = f"""
                QCheckBox::indicator:unchecked {{
                    border: 1px solid {border};
                    border-radius: 2px;
                    background-color: {fill};
                }}
                QCheckBox::indicator:unchecked:disabled {{
                    border-color: {disabled_border};
                }}
            """
        if self.styleSheet() != stylesheet:
            self.setStyleSheet(stylesheet)

    def _build_presets(self, parent: QVBoxLayout) -> None:
        group = QGroupBox("Presets")
        layout = QVBoxLayout(group)
        layout.setSpacing(6)
        actions = QHBoxLayout()
        self.preset_combo = QComboBox()
        self.preset_combo.setAccessibleName("Saved preset")
        self.preset_combo.setMinimumContentsLength(12)
        self.preset_combo.setSizeAdjustPolicy(QComboBox.SizeAdjustPolicy.AdjustToMinimumContentsLengthWithIcon)
        self.preset_combo.addItem("No preset")
        self.preset_combo.currentIndexChanged.connect(self._select_preset)
        actions.addWidget(self.preset_combo, 1)
        self.save_preset_button = _button("Save Preset…", self._save_preset)
        self.import_preset_button = _button("Import…", self._import_preset)
        self.export_preset_button = _button("Export…", self._export_preset)
        self.delete_preset_button = _button("Delete", self._delete_preset)
        for button in (
            self.save_preset_button, self.import_preset_button, self.export_preset_button, self.delete_preset_button,
        ):
            actions.addWidget(button)
        layout.addLayout(actions)
        auto_row = QHBoxLayout()
        auto_row.setSpacing(12)
        self.auto_apply_preset = QCheckBox("Auto-apply active preset to newly loaded IPAs")
        self.auto_apply_preset.toggled.connect(self._sync_preset_status)
        auto_row.addWidget(self.auto_apply_preset)
        self.preset_status = _text(wrap=True)
        self.preset_status.setForegroundRole(QPalette.ColorRole.PlaceholderText)
        auto_row.addWidget(self.preset_status, 1)
        layout.addLayout(auto_row)
        parent.addWidget(group)

    def _sync_preset_status(self) -> None:
        if self.preset_combo.currentIndex() <= 0:
            message = "No active preset"
        elif self.auto_apply_preset.isChecked():
            message = "Ready for the next IPA"
        else:
            message = "Applies on selection"
        self.preset_status.setText(message)

    def _build_source(self, parent: QVBoxLayout) -> None:
        group = QGroupBox("Input IPA")
        box = QVBoxLayout(group)
        self.choose_ipa = _button("Choose IPA…", self._choose_ipa)
        self.choose_template = _button("Copy from Template IPA…", self._choose_template)
        self.search_store = _button("Search App Store…", self._search_app_store)
        actions = QHBoxLayout()
        actions.addWidget(self.choose_ipa)
        actions.addWidget(self.choose_template)
        actions.addStretch()
        box.addLayout(actions)
        box.addWidget(self.search_store, alignment=Qt.AlignmentFlag.AlignLeft)
        current = QHBoxLayout()
        self.current_preview = IconPreview()
        self.input_name = _text("No IPA selected", wrap=True)
        self.input_name.setSizePolicy(QSizePolicy.Policy.Ignored, QSizePolicy.Policy.Preferred)
        self.input_name.setTextInteractionFlags(Qt.TextInteractionFlag.TextSelectableByMouse)
        current.addWidget(self.current_preview)
        current.addWidget(self.input_name, 1)
        box.addLayout(current)

        self.encryption_note = QWidget()
        warning = QHBoxLayout(self.encryption_note)
        warning.setContentsMargins(0, 0, 0, 0)
        badge = QLabel()
        badge.setPixmap(self.style().standardIcon(QStyle.StandardPixmap.SP_MessageBoxWarning).pixmap(20, 20))
        warning.addWidget(badge)
        warning.addWidget(
            _text("Encrypted (FairPlay)\nA patched copy still requires a decrypted binary to launch.", wrap=True), 1,
        )
        self.encryption_note.hide()
        box.addWidget(self.encryption_note)

        details = QFormLayout()
        self.metadata_labels: dict[str, QLabel] = {}
        for key, name in METADATA_FIELDS:
            label = _text("—", wrap=True)
            label.setSizePolicy(QSizePolicy.Policy.Ignored, QSizePolicy.Policy.Preferred)
            label.setTextInteractionFlags(Qt.TextInteractionFlag.TextSelectableByMouse)
            self.metadata_labels[key] = label
            details.addRow(name, label)
        box.addLayout(details)
        parent.addWidget(group)

    def _build_log(self, parent: QVBoxLayout) -> None:
        box = QGroupBox("Activity")
        layout = QVBoxLayout(box)
        self.log = QPlainTextEdit()
        self.log.setReadOnly(True)
        self.log.setMinimumHeight(100)
        layout.addWidget(self.log)
        parent.addWidget(box, 1)

    def _build_identity(self, parent: QVBoxLayout) -> None:
        box = QGroupBox("App identity")
        form = QFormLayout(box)
        form.setContentsMargins(12, 8, 12, 10)
        form.setVerticalSpacing(5)
        form.setFieldGrowthPolicy(QFormLayout.FieldGrowthPolicy.AllNonFixedFieldsGrow)
        self.fields: dict[str, QLineEdit] = {}
        for key, label in EDIT_FIELDS:
            entry = QLineEdit()
            entry.setPlaceholderText("Keep current")
            entry.setToolTip("Leave blank to keep the original value.")
            entry.setSizePolicy(QSizePolicy.Policy.Ignored, QSizePolicy.Policy.Fixed)
            self.fields[key] = entry
            if key == "bundle_id":
                self.clone = _button("+ Clone Suffix", self._add_clone_suffix)
                bundle_row = QHBoxLayout()
                bundle_row.setSpacing(6)
                bundle_row.addWidget(entry, 1)
                bundle_row.addWidget(self.clone)
                form.addRow(label, bundle_row)
            else:
                form.addRow(label, entry)
        parent.addWidget(box)

    def _build_icon_picker(self, parent: QVBoxLayout) -> None:
        box = QGroupBox("Replacement icon")
        layout = QVBoxLayout(box)
        layout.setContentsMargins(12, 8, 12, 10)
        layout.setSpacing(5)
        row = QHBoxLayout()
        self.replacement_preview = IconPreview()
        self.icon_name = _text("No replacement icon", wrap=True)
        self.icon_name.setSizePolicy(QSizePolicy.Policy.Ignored, QSizePolicy.Policy.Preferred)
        row.addWidget(self.replacement_preview)
        row.addWidget(self.icon_name, 1)
        layout.addLayout(row)
        actions = QHBoxLayout()
        self.choose_icon = _button("Choose Image…", self._choose_icon)
        self.edit_icon = _button("Edit Icon…", self._edit_icon)
        self.clear_icon = _button("Clear", self._clear_icon)
        for button in (self.choose_icon, self.edit_icon, self.clear_icon):
            actions.addWidget(button)
        actions.addStretch()
        layout.addLayout(actions)
        parent.addWidget(box)

    def _build_options(self, parent: QVBoxLayout) -> None:
        box = QGroupBox("iOS options")
        layout = QVBoxLayout(box)
        layout.setContentsMargins(12, 8, 12, 10)
        layout.setSpacing(4)
        defaults = PatchOptions()
        self.options: dict[str, QCheckBox] = {}
        for key, label in IOS_OPTIONS:
            checkbox = QCheckBox(label)
            checkbox.setChecked(getattr(defaults, key))
            self.options[key] = checkbox
            layout.addWidget(checkbox)
        parent.addWidget(box)

    def _build_footer(self, parent: QVBoxLayout) -> None:
        row = QHBoxLayout()
        progress = QVBoxLayout()
        self.status = _text("Choose an IPA to begin.", wrap=True)
        progress.addWidget(self.status)
        self.progress = QProgressBar()
        self.progress.setRange(0, 100)
        self.progress.setValue(0)
        self.progress.hide()
        progress.addWidget(self.progress)
        row.addLayout(progress, 1)
        self.patch = _button("Patch && Save IPA…", self._patch_and_save)
        row.addWidget(self.patch)
        parent.addLayout(row)

    def _refresh_controls(self) -> None:
        ready = self._ipa_path is not None and not self._busy
        self.choose_ipa.setEnabled(not self._busy)
        self.preset_combo.setEnabled(not self._busy and self.preset_combo.count() > 1)
        for widget in (self.auto_apply_preset, self.save_preset_button, self.import_preset_button):
            widget.setEnabled(not self._busy)
        for widget in (self.export_preset_button, self.delete_preset_button):
            widget.setEnabled(not self._busy and self.preset_combo.currentIndex() > 0)
        self._sync_preset_status()
        for widget in (
            self.choose_template, self.search_store, self.clone, self.choose_icon, self.patch,
            *self.fields.values(), *self.options.values(),
        ):
            widget.setEnabled(ready)
        has_icon = self._icon_path is not None or (
            self._native_icon is None and self._metadata is not None and self._metadata.icon_bytes is not None
        )
        self.edit_icon.setEnabled(ready and has_icon)
        self.edit_icon.setToolTip(
            "Editing this preview creates a flat icon." if self._native_icon or self._portable_icon else ""
        )
        self.clear_icon.setEnabled(ready and (self._icon_path is not None or self._native_icon is not None))

    def _select_preset(self) -> None:
        self._refresh_controls()
        preset = self.preset_combo.currentData()
        if preset is not None:
            self._apply_preset(preset)

    def _refresh_presets(self, selected_id: str | None = None) -> None:
        try:
            presets = list_saved_presets()
        except (PresetError, OSError) as exc:
            self.status.setText("Could not read saved presets.")
            self.log.appendPlainText(f"Could not read saved presets — {exc}")
        else:
            with QSignalBlocker(self.preset_combo):
                self.preset_combo.clear()
                self.preset_combo.addItem("No preset")
                for preset in presets:
                    self.preset_combo.addItem(preset.preset_name, preset)
                    if preset.id == selected_id:
                        self.preset_combo.setCurrentIndex(self.preset_combo.count() - 1)
        self._refresh_controls()

    def _saved_presets(self) -> list[Preset]:
        return [self.preset_combo.itemData(index) for index in range(1, self.preset_combo.count())]

    def _apply_preset(self, preset: Preset) -> None:
        source_id = self._metadata.bundle_id if self._metadata is not None else None
        needs_source_id = preset.bundle_id is None and preset.bundle_id_suffix is not None and not source_id
        bundle_id = None if needs_source_id else resolve_bundle_id(preset, source_id)
        for key, entry in self.fields.items():
            value = bundle_id if key == "bundle_id" else getattr(preset, key)
            if value is not None:
                entry.setText(value)
        for key, checkbox in self.options.items():
            value = getattr(preset, key)
            if value is not None:
                checkbox.setChecked(value)
        message = f"Applied preset “{preset.preset_name}”."
        if needs_source_id:
            message += " A source Bundle ID is needed to apply its suffix."
        catalog = preset.icon_catalog
        target = self._ipa_path

        def finish(native: NativeIcon | None, available: bool) -> None:
            status = message
            if preset.icon_bytes is not None:
                try:
                    preview = _preview(_read_icon(BytesIO(preset.icon_bytes), 512))
                    self._use_generated_icon(preset.icon_bytes, preview, f"Icon from {preset.preset_name}")
                except (OSError, ValueError, Image.DecompressionBombError) as exc:
                    if native is None:
                        self._error("Could not apply the preset icon", str(exc))
                        return
                    self._clear_icon()
                    self.log.appendPlainText(f"Could not show the preset icon preview — {exc}")
            elif native is not None:
                self._clear_icon()
            if native is not None:
                self._show_native_icon(native, catalog)
            elif catalog is not None and preset.icon_bytes is not None:
                self._portable_icon = catalog
                self._refresh_controls()
            if not available:
                if target is None:
                    status += " Load an IPA to use its saved icon appearances."
                elif preset.icon_bytes is not None:
                    status += " Using its PNG because the icon appearances could not be merged."
                else:
                    status += " The saved icon could not be applied."
            self.status.setText(status)
            self.log.appendPlainText(status)

        if catalog is None or target is None:
            finish(None, catalog is None)
            return

        def prepare(_report: Progress) -> NativeIcon | None:
            try:
                return prepare_preset_icon(catalog, target)
            except IpaError:
                return None

        self.status.setText("Preparing preset icon…")
        self._run_job(prepare, lambda native: finish(native, native is not None), "Could not apply preset")

    def _save_preset(self) -> None:
        fields = {key: entry.text().strip() or None for key, entry in self.fields.items()}
        source_id = self._metadata.bundle_id if self._metadata is not None else ""
        dialog = SavePresetDialog(
            self, fields["bundle_id"], source_id, self._icon_path, icon_catalog=self._portable_icon,
        )
        accepted = dialog.exec() == QDialog.DialogCode.Accepted
        name = dialog.name.text().strip()
        suffix = dialog.bundle_suffix()
        icon_path = self._icon_path if dialog.include_icon.isChecked() else None
        catalog = self._portable_icon if dialog.include_icon.isChecked() else None
        dialog.deleteLater()
        if not accepted:
            return
        if suffix:
            fields["bundle_id"] = None
            suffix = suffix if suffix.startswith(".") else f".{suffix}"
        options = {key: checkbox.isChecked() for key, checkbox in self.options.items()}
        existing = next(
            (preset for preset in self._saved_presets() if preset.preset_name.casefold() == name.casefold()), None,
        )
        if existing is not None and not self._confirm_preset_action(
            "Replace Preset?", f"Replace the saved preset “{existing.preset_name}”?",
        ):
            return

        def persist(_report: Progress) -> Preset:
            icon_bytes = icon_file_to_png(icon_path) if icon_path is not None else None
            settings = dict(
                **fields, **options, bundle_id_suffix=suffix, icon_bytes=icon_bytes, icon_catalog=catalog,
            )
            if existing is None:
                preset = new_preset(name, **settings)
            else:
                preset = replace(existing, preset_name=name, **settings)
            save_named_preset(preset)
            return preset

        self._run_job(persist, partial(self._activate_stored_preset, "Saved"), "Could not save preset")

    def _import_preset(self) -> None:
        filename, _ = QFileDialog.getOpenFileName(self, "Import a preset", filter=PRESET_IMPORT_FILTER)
        if filename:
            self._run_job(lambda _report: load_preset(filename), self._store_imported_preset, "Could not import preset")

    def _store_imported_preset(self, preset: Preset) -> None:
        existing = next((saved for saved in self._saved_presets() if saved.id == preset.id), None)
        if existing is not None and not self._confirm_preset_action(
            "Replace Preset?", f"Replace the saved preset “{existing.preset_name}” with the imported copy?",
        ):
            return
        self._run_job(
            lambda _report: save_named_preset(preset),
            lambda _path: self._activate_stored_preset("Imported", preset),
            "Could not import preset",
        )

    def _activate_stored_preset(self, action: str, preset: Preset) -> None:
        self.log.appendPlainText(f"{action} preset “{preset.preset_name}”.")
        self._refresh_presets(preset.id)
        current = self.preset_combo.currentData()
        if current is not None and current.id == preset.id:
            self._apply_preset(current)

    def _export_preset(self) -> None:
        preset = self.preset_combo.currentData()
        if preset is None:
            return
        filename = re.sub(r"[^\w.-]+", "-", preset.preset_name).strip(".-") or "preset"
        dialog = QFileDialog(self, "Export preset", "", PRESET_EXPORT_FILTER)
        dialog.setAcceptMode(QFileDialog.AcceptMode.AcceptSave)
        dialog.setDefaultSuffix("cloakpreset")
        dialog.selectFile(f"{filename}.cloakpreset")
        files = dialog.selectedFiles() if dialog.exec() == QDialog.DialogCode.Accepted else []
        dialog.deleteLater()
        if not files:
            return
        output = Path(files[0])
        if output.suffix.lower() not in ("", ".cloakpreset"):
            self._error("Use a .cloakpreset extension", "Choose a filename ending in .cloakpreset.")
            return
        self._run_job(
            lambda _report: save_preset(preset, output), self._show_exported_preset, "Could not export preset",
        )

    def _show_exported_preset(self, path: Path) -> None:
        self.status.setText(f"Exported {path.name}")
        self.log.appendPlainText(f"Exported preset to {path}")

    def _delete_preset(self) -> None:
        preset = self.preset_combo.currentData()
        if preset is None or not self._confirm_preset_action(
            "Delete Preset?", f"Delete the saved preset “{preset.preset_name}”?",
        ):
            return

        def deleted(removed: bool) -> None:
            message = f"Deleted preset “{preset.preset_name}”." if removed else "Preset was already removed."
            self.status.setText(message)
            self.log.appendPlainText(message)
            self._refresh_presets()

        self._run_job(lambda _report: delete_named_preset(preset.id), deleted, "Could not delete preset")

    def _confirm_preset_action(self, title: str, message: str) -> bool:
        button = QMessageBox.StandardButton
        return QMessageBox.question(self, title, message, button.Yes | button.No, button.No) == button.Yes

    def _error(self, title: str, message: str) -> None:
        self.status.setText(title)
        self.log.appendPlainText(f"{title} — {message}")
        QMessageBox.critical(self, title, message)

    def _run_job(
        self, work: Callable[[Progress], object], success: Callable, title: str, *, patch: bool = False,
    ) -> None:
        self._busy = True
        self.progress.setVisible(patch)
        self._refresh_controls()

        def idle() -> None:
            self.progress.hide()
            self._busy = False
            self._refresh_controls()

        def done(result: object) -> None:
            idle()
            success(result)

        def failed(message: str) -> None:
            idle()
            self._error(title, message)

        self._jobs.start(work, done, failed, self._show_progress if patch else None)

    def _choose_ipa(self) -> None:
        path, _ = QFileDialog.getOpenFileName(self, "Choose an IPA", filter=IPA_FILTER)
        if path:
            self._inspect_path(Path(path))

    def _inspect_path(self, path: Path) -> None:
        self.status.setText("Inspecting IPA…")
        self.progress.setValue(0)
        self.log.appendPlainText(f"Inspecting {path.name}")
        self._run_job(
            lambda _report: _inspect_with_preview(path),
            lambda result: self._show_metadata(path, *result),
            "Could not inspect IPA",
        )

    def _show_metadata(self, path: Path, metadata: IpaMetadata, preview: Image.Image | None) -> None:
        self._ipa_path = path
        self._metadata = metadata
        self.input_name.setText(path.name)
        self.current_preview.set_image(preview)
        self.encryption_note.setVisible(bool(getattr(metadata, "is_encrypted", False)))
        for key, label in self.metadata_labels.items():
            value = getattr(metadata, key)
            if key == "has_assets_car":
                value = "Present" if value else "Absent"
            label.setText(str(value) if value != "" else "—")
        for key, entry in self.fields.items():
            entry.clear()
            entry.setPlaceholderText(getattr(metadata, key) or "Keep current")
        self._clear_icon()
        self.status.setText("Ready to patch.")
        self.log.appendPlainText(f"Loaded {path.name}")
        preset = self.preset_combo.currentData()
        if self.auto_apply_preset.isChecked() and preset is not None:
            self._apply_preset(preset)

    def _add_clone_suffix(self) -> None:
        field = self.fields["bundle_id"]
        bundle_id = field.text().strip() or (self._metadata.bundle_id if self._metadata is not None else "")
        if not bundle_id:
            self.status.setText("Enter a bundle ID before adding a clone suffix.")
            field.setFocus()
            return
        field.setText(_next_clone_id(bundle_id))
        self.status.setText("Ready to patch.")

    def _choose_template(self) -> None:
        filename, _ = QFileDialog.getOpenFileName(self, "Choose a template IPA", filter=IPA_FILTER)
        if not filename:
            return
        path = Path(filename)
        target = self._ipa_path
        self.status.setText("Inspecting template IPA…")

        def inspect_template(_report: Progress):
            metadata, preview = _inspect_with_preview(path)
            native_icon, incompatible = None, False
            if target is not None and metadata.has_assets_car:
                try:
                    native_icon = prepare_template_icon(path, target)
                except IpaError:
                    incompatible = True
            return metadata, preview, native_icon, incompatible

        self._run_job(
            inspect_template,
            lambda result: self._show_template(path, *result),
            "Could not inspect template IPA",
        )

    def _show_template(
        self, path: Path, metadata: IpaMetadata, preview: Image.Image | None,
        native_icon: NativeIcon | None, incompatible: bool,
    ) -> None:
        self.status.setText("Ready to patch.")
        assets = "Assets.car present" if metadata.has_assets_car else "Assets.car absent"
        notes = (f"{metadata.plugins_count} PlugIns · {metadata.watch_count} Watch apps · {assets}",)
        if getattr(metadata, "is_encrypted", False):
            notes = ("Encrypted — template OK", *notes)
        icon = ""
        if native_icon is not None:
            icon = "Layered icon and its iOS appearances" if native_icon.layered else "Icon with appearance variants"
        elif preview is not None:
            icon = "Flat image. The catalog could not be merged." if incompatible else "Default icon image"
        values = {
            "app_name": metadata.app_name, "bundle_id": metadata.bundle_id, "icon": icon,
            "version": metadata.version, "build_number": metadata.build_number,
            "minimum_os_version": metadata.minimum_os_version, "enable_file_sharing": metadata.file_sharing_enabled,
        }
        source = _CopySource("Copy from Template IPA", path.name, values, preview, notes)
        selection, suffix = self._select_fields(source)
        artwork = (metadata.icon_bytes, preview) if metadata.icon_bytes is not None and preview is not None else None
        self._copy_settings(source, selection, suffix, artwork, native_icon)

    def _search_app_store(self) -> None:
        dialog = AppStoreDialog(self, self._jobs)
        result = dialog.exec()
        selection = dialog.selection
        dialog.deleteLater()
        if result == QDialog.DialogCode.Accepted and selection is not None:
            self._show_store_template(*selection)

    def _show_store_template(self, app: AppStoreApp, preview: Image.Image | None) -> None:
        values = {
            "app_name": app.app_name, "bundle_id": app.bundle_id,
            "icon": bool(app.artwork_url or app.artwork_thumb_url),
            "version": app.version, "minimum_os_version": app.minimum_os_version,
        }
        source = _CopySource("Copy from App Store", app.app_name or app.bundle_id, values, preview, (app.seller_name,))
        selected, suffix = self._select_fields(source)
        if "icon" not in selected:
            self._copy_settings(source, selected, suffix)
            return
        self.status.setText("Downloading App Store artwork…")

        def fetch(_report: Progress) -> tuple[bytes, Image.Image]:
            png = download_artwork(app.artwork_url, fallback_url=app.artwork_thumb_url)
            return png, _preview(_read_icon(BytesIO(png), 512))

        self._run_job(
            fetch, lambda artwork: self._copy_settings(source, selected, suffix, artwork),
            "Could not download App Store artwork",
        )

    def _select_fields(self, source: _CopySource) -> tuple[set[str], bool]:
        dialog = CopySettingsDialog(self, source)
        accepted = dialog.exec() == QDialog.DialogCode.Accepted
        selected = dialog.selection() if accepted else set()
        suffix = dialog.suffix.isEnabled() and dialog.suffix.isChecked()
        dialog.deleteLater()
        return selected, suffix

    def _copy_settings(
        self, source: _CopySource, selection: set[str], suffix: bool,
        artwork: tuple[bytes, Image.Image] | None = None,
        native_icon: NativeIcon | None = None,
    ) -> None:
        if not selection:
            return
        if "icon" in selection and artwork is not None:
            try:
                self._use_generated_icon(*artwork, f"Icon from {source.name}")
            except OSError as exc:
                self._error("Could not save copied icon", str(exc))
                return
        if "icon" in selection and native_icon is not None:
            if artwork is None:
                self._clear_icon()
            self._show_native_icon(native_icon, native_icon.portable)
        for key in selection:
            if key in self.fields:
                value = str(source.values[key])
                if key == "bundle_id" and value and suffix:
                    value = _next_clone_id(value)
                self.fields[key].setText(value)
            elif key == "enable_file_sharing":
                self.options[key].setChecked(bool(source.values[key]))
        self.status.setText("Template settings copied.")
        self.log.appendPlainText(f"Copied selected settings from {source.name}")

    def _choose_icon(self) -> None:
        filename, _ = QFileDialog.getOpenFileName(
            self, "Choose a replacement icon", filter=ICON_FILTER,
        )
        if not filename:
            return
        path = Path(filename)
        self.status.setText("Loading icon preview…")
        self._run_job(
            lambda _report: _preview(_read_icon(path, 512)),
            partial(self._show_replacement_icon, path),
            "Could not load icon",
        )

    def _edit_icon(self) -> None:
        if self._icon_path is not None:
            source = self._icon_path
        elif self._metadata is not None and self._metadata.icon_bytes is not None:
            source = BytesIO(self._metadata.icon_bytes)
        else:
            return
        self.status.setText("Opening icon editor…")
        self._run_job(
            lambda _report: _read_icon(source, EDITOR_IMAGE_LIMIT),
            self._show_icon_editor, "Could not open icon editor",
        )

    def _show_icon_editor(self, image: Image.Image) -> None:
        self.status.setText("Ready to patch.")
        dialog = IconEditorDialog(self, image)
        if dialog.exec() == QDialog.DialogCode.Accepted:
            try:
                icon = dialog.canvas.export()
                self._use_generated_icon(_png_bytes(icon), _preview(icon), "Edited icon.png")
            except OSError as exc:
                self._error("Could not save edited icon", str(exc))
        dialog.deleteLater()

    def _use_generated_icon(self, data: bytes, preview: Image.Image, name: str) -> None:
        if self._icon_temp is None:
            self._icon_temp = TemporaryDirectory(prefix="ios-cloak-icons-")
        with NamedTemporaryFile(dir=self._icon_temp.name, suffix=".png", delete=False) as png:
            png.write(data)
        self._show_replacement_icon(Path(png.name), preview, name)

    def _show_replacement_icon(self, path: Path, preview: Image.Image, name: str | None = None) -> None:
        self._icon_path = path
        self._native_icon = None
        self._portable_icon = None
        self.icon_name.setText(name or path.name)
        self.replacement_preview.set_image(preview)
        self.status.setText("Ready to patch.")
        self._refresh_controls()

    def _show_native_icon(self, native: NativeIcon, catalog: IconCatalog | None) -> None:
        self._native_icon = native
        self._portable_icon = catalog
        self.icon_name.setText("Layered icon" if native.layered else "Icon with appearances")
        self._refresh_controls()

    def _clear_icon(self) -> None:
        self._icon_path = None
        self._native_icon = None
        self._portable_icon = None
        self.icon_name.setText("No replacement icon")
        self.replacement_preview.set_image(None)
        self._refresh_controls()

    def _patch_and_save(self) -> None:
        source = self._ipa_path
        if source is None or self._busy:
            return
        dialog = QFileDialog(self, "Save patched IPA", str(source.parent), IPA_FILTER)
        dialog.setAcceptMode(QFileDialog.AcceptMode.AcceptSave)
        dialog.setDefaultSuffix("ipa")
        dialog.selectFile(f"{source.stem}-patched.ipa")
        accepted = dialog.exec() == QDialog.DialogCode.Accepted
        files = dialog.selectedFiles() if accepted else []
        dialog.deleteLater()
        if not files:
            return
        output = Path(files[0])
        if output.suffix.lower() != ".ipa":
            self._error("Use an .ipa extension", "Choose a filename ending in .ipa.")
            return

        fields = {key: entry.text().strip() or None for key, entry in self.fields.items()}
        options = PatchOptions(
            app_name=fields["app_name"],
            bundle_id=fields["bundle_id"],
            version=fields["version"],
            build_number=fields["build_number"],
            minimum_os_version=fields["minimum_os_version"],
            icon_path=self._icon_path,
            native_icon=self._native_icon,
            strip_extensions=self.options["strip_extensions"].isChecked(),
            enable_file_sharing=self.options["enable_file_sharing"].isChecked(),
            remove_supported_devices=self.options["remove_supported_devices"].isChecked(),
            strip_code_signature=self.options["strip_code_signature"].isChecked(),
        )
        self.progress.setValue(0)
        self.status.setText("Preparing patch…")
        self.log.appendPlainText(f"Patching {source.name}")
        self._run_job(
            lambda report: patch_ipa(source, output, options, on_progress=report),
            partial(self._show_result, source), "Could not patch IPA", patch=True,
        )

    def _show_progress(self, percent: int, message: str) -> None:
        self.progress.setValue(percent)
        self.status.setText(message)
        self.log.appendPlainText(f"{percent:>3}%  {message}")

    def _show_result(self, source: Path, result: PatchResult) -> None:
        self.progress.setValue(100)
        self.status.setText(f"Saved {result.output_path.name}")
        self.log.appendPlainText(f"Saved to {result.output_path}")
        for line in result.summary:
            self.log.appendPlainText(line)
        box = QMessageBox(QMessageBox.Icon.Information, "IPA saved", "", parent=self)
        box.setTextFormat(Qt.TextFormat.PlainText)
        box.setText(f"Saved to\n{result.output_path}")
        box.setInformativeText("\n".join(f"• {line}" for line in result.summary))
        box.exec()
        box.deleteLater()
        if source == result.output_path:
            self._inspect_path(source)

    def closeEvent(self, event: QCloseEvent) -> None:
        if self._busy:
            self.status.setText("Wait for the current operation to finish.")
            event.ignore()
            return
        self._cleanup_temp()
        super().closeEvent(event)

    def _cleanup_temp(self) -> None:
        if self._icon_temp is not None:
            self._icon_temp.cleanup()
            self._icon_temp = None


def main() -> int:
    app = QApplication(sys.argv)
    app.setApplicationName("iOS Cloak")
    window = IpaEditor()
    window.show()
    try:
        return app.exec()
    finally:
        window._cleanup_temp()


if __name__ == "__main__":
    raise SystemExit(main())
