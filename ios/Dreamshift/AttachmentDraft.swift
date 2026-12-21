import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// Files for a message (photos, a camera shot, files, a pasted image or document), like the Mac's attachments: each one uploads
/// at once (/api/upload) and the message then lists their paths for the agent, in the same words as web/Attach.tsx
/// (`AttachmentDraft` in TaskDetailView.swift reads that list back for the chat).
@MainActor
final class AttachmentDraft: ObservableObject {
    struct Item: Identifiable {
        let id = UUID()
        var name: String
        /// Unknown for a file that came back with its message (`restore`).
        var size: Int?
        var thumbnail: UIImage?
        var path: String?
        var error: String?
        /// A picture that came back with its message: it counts as one before its thumbnail loads.
        var sentImage = false
        var isImage: Bool { thumbnail != nil || sentImage }
    }

    @Published private(set) var items: [Item] = []
    /// Called with the 1-based image number when an image is removed, so `[image #n]` labels typed by hand
    /// renumber. Adding an image never puts a label into the text on the phones: it only goes into the attachments.
    var onImageRemoved: ((Int) -> Void)?
    var uploading: Bool { items.contains { $0.path == nil && $0.error == nil } }
    var ready: [Item] { items.filter { $0.path != nil } }
    var isEmpty: Bool { items.isEmpty }

    /// 1-based image index among attached image items, nil for non-images.
    func imageNumber(of id: UUID) -> Int? {
        var n = 0
        for it in items where it.isImage {
            n += 1
            if it.id == id { return n }
        }
        return nil
    }

    /// The message text with the uploaded files listed for the agent (web/Attach.tsx `compose`).
    func compose(_ text: String) -> String {
        var imgIndex = 0
        var list: [String] = []
        for it in items {
            let isImg = it.isImage
            if isImg { imgIndex += 1 }
            guard let path = it.path else { continue }
            list.append(isImg ? "- \(path) (image #\(imgIndex))" : "- \(path)")
        }
        if list.isEmpty { return text }
        return "\(text)\n\n\(Attachments.marker)\n\(list.joined(separator: "\n"))".trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// The message text once every upload has ended (failed ones left out): a message can go before its uploads end.
    func composeWhenReady(_ text: String) async -> String {
        while uploading { try? await Task.sleep(for: .milliseconds(150)) }
        return compose(text)
    }

    /// Puts a message's files back into the list (Fork, Rewind, Edit of a queued message): they are on the server already,
    /// so nothing uploads again. Returns the message's text, its "[image #n]" labels renumbered to the place each
    /// picture now has in the list.
    func restore(_ message: String, api: API?) -> String {
        let m = Attachments.split(message)
        guard !m.files.isEmpty else { return message }
        var number = items.filter(\.isImage).count
        var renumbered: [Int: Int] = [:]
        for path in m.files {
            let old = m.refs.first { $0.value == path }?.key
            let image = old != nil || (Media.isMedia(path) && !Media.isVideo(path))
            let item = Item(name: (path as NSString).lastPathComponent, size: nil, path: path, sentImage: image)
            items.append(item)
            guard image else { continue }
            number += 1
            if let old { renumbered[old] = number }
            guard let api else { continue }
            Task {
                let img = await MediaCache.image(path, api: api)
                if let i = items.firstIndex(where: { $0.id == item.id }) { items[i].thumbnail = img?.preparingThumbnail(of: CGSize(width: 96, height: 96)) }
            }
        }
        return m.body.replacing(#/\[image #(\d+)\]/#) { l in Int(l.1).flatMap { renumbered[$0] }.map { "[image #\($0)]" } ?? String(l.0) }
    }

    func remove(_ id: UUID) {
        let imgNum = imageNumber(of: id)
        items.removeAll { $0.id == id }
        held[id] = nil
        if let imgNum { onImageRemoved?(imgNum) }
    }
    func clear() { items = []; held = [:] }
    /// Takes these files out of the box at once when a message goes (the chat already shows it); the box's text was
    /// sent with their `[image #n]` labels, so the labels are not touched. `putBack` returns them when sending failed.
    func take(_ ids: [UUID]) -> [Item] {
        let taken = items.filter { ids.contains($0.id) }
        items.removeAll { ids.contains($0.id) }
        return taken
    }
    func putBack(_ taken: [Item]) {
        let back = taken.filter { t in !items.contains { $0.id == t.id } }
        items = back + items
    }

    func add(_ data: Data, name: String, thumbnail: UIImage?, api: API?) {
        let item = Item(name: name, size: data.count, thumbnail: thumbnail)
        items.append(item)
        upload(item.id, data, api: api)
    }

    /// The bytes of a failed upload that another try may fix (no connection, a passing server error): the chip's
    /// Try again sends them without the file picked again (web/Attach.tsx, web/uploadfile.ts).
    private var held: [UUID: Data] = [:]
    private var lastAPI: API?
    func canRetry(_ id: UUID) -> Bool { held[id] != nil }

    /// Waits before the 2nd and 3rd try after a passing server error (web/uploadfile.ts RETRY_WAITS). A lost
    /// connection is already tried again inside `API.perform`.
    static let retryWaits: [UInt64] = [800, 2500]

    /// Whether another try can help: no connection, or a passing server error (5xx, 408, 429); not a refusal (413, 403).
    nonisolated static func retryable(_ error: Error) -> Bool {
        switch error {
        case let APIError.http(code, _): return code >= 500 || code == 408 || code == 429
        case APIError.offline(_), APIError.mesh(_): return true
        case is URLError: return true
        default: return false
        }
    }

    /// Uploads the data of an item that is already in the list (it shows "Uploading…" until then).
    private func upload(_ id: UUID, _ data: Data, api: API?) {
        guard let i = items.firstIndex(where: { $0.id == id }) else { return }
        items[i].size = data.count
        items[i].error = nil
        let name = items[i].name
        guard let api else { return fail(id, tr("Not connected.")) }
        lastAPI = api
        if data.count > Self.limit { return fail(id, tr("Larger than 50 MB.")) }
        held[id] = nil
        Task {
            var tries = 0
            while true {
                do {
                    let u = try await api.upload(data, name: name)
                    if let i = items.firstIndex(where: { $0.id == id }) { items[i].path = u.path }
                    return
                } catch {
                    let again = Self.retryable(error)
                    if again, tries < Self.retryWaits.count, items.contains(where: { $0.id == id }) {
                        try? await Task.sleep(nanoseconds: Self.retryWaits[tries] * 1_000_000)
                        tries += 1
                        continue
                    }
                    ErrorLog.add("Upload failed (\(data.count) bytes): \(error.localizedDescription)") // i18n-ignore: log line
                    if again, items.contains(where: { $0.id == id }) { held[id] = data }
                    fail(id, error.localizedDescription)
                    return
                }
            }
        }
    }

    /// Try again for a failed file: the same chip and image number, the bytes kept from the first try.
    func retry(_ id: UUID) {
        guard let data = held[id] else { return }
        upload(id, data, api: lastAPI)
    }

    /// A photo as JPEG (HEIC and large photos too: the agent reads JPEG, and a phone photo shrinks to a few hundred KB).
    func addImage(_ image: UIImage, name: String, api: API?) {
        let img = image.scaledDown(maxSide: 2560)
        guard let data = img.jpegData(compressionQuality: 0.85) else { return }
        let base = (name as NSString).deletingPathExtension
        add(data, name: "\(base.isEmpty ? "photo" : base).jpg", thumbnail: img.preparingThumbnail(of: CGSize(width: 96, height: 96)), api: api)
    }

    func addPhotos(_ picked: [PhotosPickerItem], api: API?) async {
        for (n, p) in picked.enumerated() {
            guard let data = try? await p.loadTransferable(type: Data.self) else { continue }
            if let img = UIImage(data: data) { addImage(img, name: "photo-\(Self.stamp())-\(n + 1)", api: api) }
            else { add(data, name: "file-\(n + 1)", thumbnail: nil, api: api) }
        }
    }

    func addFiles(_ urls: [URL], api: API?) {
        for url in urls {
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            guard let data = try? Data(contentsOf: url) else {
                items.append(Item(name: url.lastPathComponent, size: 0, error: tr("Could not read the file.")))
                continue
            }
            let img = UTType(filenameExtension: url.pathExtension)?.conforms(to: .image) == true ? UIImage(data: data) : nil
            add(data, name: url.lastPathComponent, thumbnail: img?.preparingThumbnail(of: CGSize(width: 96, height: 96)), api: api)
        }
    }

    /// Images and files on the clipboard (a screenshot, a copied photo, a PDF or document copied in Files or Mail).
    func paste(api: API?) { addPasted(UIPasteboard.general.itemProviders, api: api) }

    /// Pasted clipboard items: from the paperclip's "Paste" or straight into the text box (FilePaste). A file keeps its
    /// name and bytes as they are; an image goes the photo way (JPEG). Each item shows in the list at once, in order.
    func addPasted(_ providers: [NSItemProvider], api: API?) {
        let stamp = Self.stamp()
        for (n, p) in providers.enumerated() {
            let fallback = "pasted-\(stamp)-\(n + 1)"
            if let type = p.registeredTypeIdentifiers.first(where: Clipboard.isFile) {
                let item = Item(name: Self.fileName(p.suggestedName, type: type, fallback: fallback), size: 0)
                let id = item.id
                items.append(item)
                p.loadDataRepresentation(forTypeIdentifier: type) { data, _ in
                    Task { @MainActor in
                        if let data { self.upload(id, data, api: api) } else { self.fail(id, tr("Could not read the file.")) }
                    }
                }
            } else if p.canLoadObject(ofClass: UIImage.self) {
                p.loadObject(ofClass: UIImage.self) { obj, _ in
                    guard let img = obj as? UIImage else { return }
                    Task { @MainActor in self.addImage(img, name: fallback, api: api) }
                }
            }
        }
    }

    /// The pasted file's name: the name the other app gave it, else `fallback`, with the type's extension when it has none.
    static func fileName(_ suggested: String?, type: String, fallback: String) -> String {
        let base = (suggested?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? fallback
        guard (base as NSString).pathExtension.isEmpty, let ext = UTType(type)?.preferredFilenameExtension else { return base }
        return "\(base).\(ext)"
    }

    private func fail(_ id: UUID, _ message: String) {
        if let i = items.firstIndex(where: { $0.id == id }) { items[i].error = message }
    }

    static let limit = 50 * 1024 * 1024
    private static func stamp() -> String { Date().formatted(.iso8601.year().month().day().time(includingFractionalSeconds: false).timeSeparator(.omitted)).replacingOccurrences(of: ":", with: "") }
}

extension UIImage {
    /// The same picture with its long side at most `maxSide` points (pixels at scale 1); smaller pictures as they are.
    func scaledDown(maxSide: CGFloat) -> UIImage {
        let w = size.width * scale, h = size.height * scale
        let longest = max(w, h)
        guard longest > maxSide else { return self }
        let f = maxSide / longest
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: CGSize(width: w * f, height: h * f), format: format).image { _ in draw(in: CGRect(x: 0, y: 0, width: w * f, height: h * f)) }
    }
}

/// The paperclip: photos, camera, files, paste, and optional `@` folder reference.
struct AttachButton: View {
    @ObservedObject var files: AttachmentDraft
    let api: API?
    /// Inside the reply box (its left end): no circle of its own, the box is the background.
    var inField = false
    /// Optional action to open the `@` folder reference picker.
    var onFolderRef: (() -> Void)? = nil
    @State private var photos = false
    @State private var picked: [PhotosPickerItem] = []
    @State private var camera = false
    @State private var importer = false

    var body: some View {
        Menu {
            Button { photos = true } label: { Label(tr("Photo Library"), systemImage: "photo.on.rectangle") }
            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                Button { camera = true } label: { Label(tr("Take Photo"), systemImage: "camera") }
            }
            Button { importer = true } label: { Label(tr("Choose File"), systemImage: "folder") }
            if let onFolderRef {
                Button { onFolderRef() } label: { Label(tr("Reference a folder"), systemImage: "at") }
            }
            if Clipboard.hasAttachments {
                Button { files.paste(api: api) } label: {
                    Label(Clipboard.hasFiles ? tr("Paste File") : tr("Paste Image"), systemImage: "doc.on.clipboard")
                }
            }
        } label: {
            Image(systemName: "paperclip")
                .font(.system(size: inField ? 17 : 16, weight: .semibold))
                .frame(width: inField ? 44 : 34, height: inField ? Composer.row : 34)
                .foregroundStyle(inField ? Palette.inkMuted : Palette.ink)
                .background(inField ? Color.clear : Palette.surfaceHover, in: Circle())
                .contentShape(Rectangle())
        }
        .accessibilityLabel(tr("Attach"))
        .photosPicker(isPresented: $photos, selection: $picked, maxSelectionCount: 10, matching: .any(of: [.images, .screenshots]))
        .onChange(of: picked) { _, list in
            guard !list.isEmpty else { return }
            picked = []
            Task { await files.addPhotos(list, api: api) }
        }
        .fileImporter(isPresented: $importer, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            if case let .success(urls) = result { files.addFiles(urls, api: api) }
        }
        .fullScreenCover(isPresented: $camera) {
            CameraPicker { img in if let img { files.addImage(img, name: "camera-\(Int(Date().timeIntervalSince1970))", api: api) } }
                .ignoresSafeArea()
        }
    }
}

/// The attached files above the text box: a thumbnail or icon, the name, its state, and a remove button.
struct AttachmentChips: View {
    @ObservedObject var files: AttachmentDraft

    var body: some View {
        if !files.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(files.items) { it in chip(it) }
                }
                .padding(.vertical, 2)
            }
        }
    }

    private func chip(_ it: AttachmentDraft.Item) -> some View {
        return HStack(spacing: 8) {
            Group {
                if let t = it.thumbnail {
                    Image(uiImage: t).resizable().scaledToFill()
                } else {
                    Image(systemName: "doc").iconSize(.regular).foregroundStyle(Palette.inkMuted)
                }
            }
            .frame(width: 32, height: 32)
            .background(Palette.surfaceStrong)
            .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            VStack(alignment: .leading, spacing: 1) {
                Text(it.name).font(.caption.weight(.medium)).foregroundStyle(Palette.ink).lineLimit(1).truncationMode(.middle)
                Group {
                    if let e = it.error { Text(e).foregroundStyle(Palette.danger).lineLimit(2) }
                    else if it.path == nil { Text(tr("Uploading…")).foregroundStyle(Palette.inkFaint) }
                    else if let size = it.size { Text(ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file)).foregroundStyle(Palette.inkFaint) }
                }
                .font(.caption).lineLimit(1)
            }
            .frame(maxWidth: 140, alignment: .leading)
            if it.error != nil, files.canRetry(it.id) {
                Button { files.retry(it.id) } label: {
                    Image(systemName: "arrow.clockwise").font(.caption2.weight(.bold)).foregroundStyle(Palette.ink)
                        .frame(width: 20, height: 20).background(Palette.surfaceStrong, in: Circle())
                        .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                }
                .padding(.vertical, -6).padding(.horizontal, -6)
                .accessibilityLabel(tr("Try again"))
            }
            Button { withAnimation(.snappy) { files.remove(it.id) } } label: {
                Image(systemName: "xmark").font(.caption2.weight(.bold)).foregroundStyle(Palette.inkMuted)
                    .frame(width: 20, height: 20).background(Palette.surfaceStrong, in: Circle())
                    .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
            }
            .padding(.vertical, -6).padding(.horizontal, -6)
            .accessibilityLabel(tr("Remove {name}", ["name": it.name]))
        }
        .padding(.leading, 4).padding(.trailing, 6).padding(.vertical, 4)
        .background(Palette.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(it.error == nil ? Palette.line : Palette.danger.opacity(0.5), lineWidth: 1))
    }
}

/// The camera, for one photo.
struct CameraPicker: UIViewControllerRepresentable {
    let done: (UIImage?) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let c = UIImagePickerController()
        c.sourceType = .camera
        c.delegate = context.coordinator
        return c
    }

    func updateUIViewController(_: UIImagePickerController, context _: Context) {}
    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let parent: CameraPicker
        init(_ p: CameraPicker) { parent = p }
        func imagePickerController(_: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            parent.done(info[.originalImage] as? UIImage)
            parent.dismiss()
        }

        func imagePickerControllerDidCancel(_: UIImagePickerController) {
            parent.done(nil)
            parent.dismiss()
        }
    }
}
