import SwiftUI
import UIKit

/// Value snapshot handed to `ChatList` on each `TaskChat` body update.
struct ChatListInput {
    var items: [ChatListItem]
    var rows: [String: ChatRow]
    var inputs: [String: ChatRowInputs]
    var actions: ChatRowActions
    var live: AgentText
    var tail: (ChatListItem) -> AnyView
    var card: (() -> AnyView)?
    var cardId: String?
    var scrollRequest: ChatScrollRequest?
    var sent: Int
    var loaded: Bool
    var dockIds: Set<String>
    var topInset: CGFloat
    var env: ChatCellEnvironment
    var onAtEndChanged: (Bool) -> Void
    var onCardInSightChanged: (Bool) -> Void
    var onReadingCardChanged: (Bool) -> Void
    var onConsumedScroll: (UUID) -> Void
    /// The person scrolled to within a screen of the top (the page before the loaded rows may load, ChatModel.loadEarlier).
    var onNearTop: () -> Void = {}
}

/// SwiftUI bridge hosting `ChatListController`. `sizeThatFits` takes the full proposed area so SwiftUI never shrinks
/// or stretches the list to fit its content.
struct ChatList: UIViewControllerRepresentable {
    let input: ChatListInput

    func makeUIViewController(context: Context) -> ChatListController {
        ChatListController()
    }

    func updateUIViewController(_ controller: ChatListController, context: Context) {
        controller.update(input)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiViewController: ChatListController, context: Context) -> CGSize? {
        guard let w = proposal.width, let h = proposal.height else { return nil }
        return CGSize(width: w, height: h)
    }
}

/// Collection view subclass that intercepts bounds size changes (keyboard, composer growth, rotation, split view)
/// right around `super.layoutSubviews()` so bottom pinning runs inside UIKit's active animation transaction.
@MainActor
final class ChatCollectionView: UICollectionView {
    var onWillChangeBounds: ((CGSize, CGSize) -> Void)?
    var onDidChangeBounds: ((CGSize, CGSize) -> Void)?
    private var lastBoundsSize: CGSize = .zero

    override func layoutSubviews() {
        let oldSize = lastBoundsSize
        let newSize = bounds.size
        let sizeChanged = abs(oldSize.width - newSize.width) > 0.5 || abs(oldSize.height - newSize.height) > 0.5
        if sizeChanged, oldSize != .zero {
            onWillChangeBounds?(oldSize, newSize)
        }
        let chatLayout = collectionViewLayout as? ChatListLayout
        chatLayout?.beginLayoutPass()
        super.layoutSubviews()
        chatLayout?.endLayoutPass()
        // Heights held back by the per-pass cap (a fast fling over many new rows) go in before this frame is drawn:
        // one more pass, not nested, so no row shows one frame at its estimated height and then jumps. Anything
        // that pass holds back again waits for the next tick as before.
        if let chatLayout, chatLayout.hasPendingHeights {
            chatLayout.flushPendingHeights()
            chatLayout.beginLayoutPass()
            super.layoutSubviews()
            chatLayout.endLayoutPass()
        }
        if sizeChanged {
            lastBoundsSize = newSize
            if oldSize != .zero {
                onDidChangeBounds?(oldSize, newSize)
            }
        }
    }
}

/// Cell for `UIHostingConfiguration` rows: constrains horizontal fitting to the layout's `itemWidth` (`.required`)
/// so multi-line SwiftUI text wraps to the column width before self-sizing its height.
@MainActor
final class ChatHostedCell: UICollectionViewCell {
    /// Up to the next whole pixel, ignoring float noise: a plain `ceil` turned 325.0001 into 326, so a row's height
    /// flipped between 325 and 326 at every layout pass.
    nonisolated static func pixelCeil(_ h: CGFloat, scale: CGFloat) -> CGFloat {
        let s = max(scale, 1)
        return ceil(h * s - 0.01) / s
    }

    override func preferredLayoutAttributesFitting(
        _ layoutAttributes: UICollectionViewLayoutAttributes
    ) -> UICollectionViewLayoutAttributes {
        // Not `super`: it measures the SwiftUI row once more (at a free width), doubling the work of every row
        // that comes into view while the person scrolls.
        guard let attrs = layoutAttributes.copy() as? UICollectionViewLayoutAttributes else {
            return super.preferredLayoutAttributesFitting(layoutAttributes)
        }
        let targetWidth = layoutAttributes.size.width
        guard targetWidth > 0 else { return super.preferredLayoutAttributesFitting(layoutAttributes) }
        let fitted = contentView.systemLayoutSizeFitting(
            CGSize(width: targetWidth, height: UIView.layoutFittingCompressedSize.height),
            withHorizontalFittingPriority: .required,
            verticalFittingPriority: .fittingSizeLevel
        )
        // Any safe area that still reaches the cell is not part of the row (see viewSafeAreaInsetsDidChange).
        let safe = contentView.safeAreaInsets.top + contentView.safeAreaInsets.bottom
        attrs.frame.size = CGSize(width: targetWidth, height: Self.pixelCeil(max(0, fitted.height - safe), scale: traitCollection.displayScale))
        return attrs
    }
}

/// Cell that embeds the persistent `cardHost.view` without creating a new SwiftUI state tree on cell reuse.
@MainActor
final class ChatCardHostCell: UICollectionViewCell {
    private weak var hostedView: UIView?

    func attach(_ view: UIView) {
        if view.superview !== contentView {
            view.removeFromSuperview()
            view.translatesAutoresizingMaskIntoConstraints = false
            contentView.addSubview(view)
            NSLayoutConstraint.activate([
                view.topAnchor.constraint(equalTo: contentView.topAnchor),
                view.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
                view.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
                view.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
            ])
        }
        hostedView = view
    }

    override func preferredLayoutAttributesFitting(
        _ layoutAttributes: UICollectionViewLayoutAttributes
    ) -> UICollectionViewLayoutAttributes {
        guard let attrs = layoutAttributes.copy() as? UICollectionViewLayoutAttributes else {
            return super.preferredLayoutAttributesFitting(layoutAttributes)
        }
        let targetWidth = layoutAttributes.size.width
        guard targetWidth > 0, hostedView != nil else { return attrs }
        let fitted = contentView.systemLayoutSizeFitting(
            CGSize(width: targetWidth, height: UIView.layoutFittingCompressedSize.height),
            withHorizontalFittingPriority: .required,
            verticalFittingPriority: .fittingSizeLevel
        )
        if fitted.height > 1 {
            let safe = contentView.safeAreaInsets.top + contentView.safeAreaInsets.bottom
            attrs.frame.size = CGSize(width: targetWidth, height: ChatHostedCell.pixelCeil(max(1, fitted.height - safe), scale: traitCollection.displayScale))
        }
        return attrs
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        if let v = hostedView, v.superview === contentView {
            v.removeFromSuperview()
        }
        hostedView = nil
    }
}

/// Streaming bubble cell root: observes only `AgentText` so new deltas self-size only this one cell.
private struct ChatStreamCellView: View {
    @ObservedObject var live: AgentText
    let env: ChatCellEnvironment

    var body: some View {
        if !live.shown.isEmpty {
            ChatCellRoot(env: env) {
                StreamingBubble(live: live) {}
            }
        }
    }
}

/// Owns the virtualized `ChatCollectionView`, `ChatListLayout`, diffable data source, height cache and persistent
/// open-card `UIHostingController`.
@MainActor
final class ChatListController: UIViewController, UICollectionViewDelegate {
    private let layout = ChatListLayout()
    private lazy var collectionView = ChatCollectionView(frame: .zero, collectionViewLayout: layout)
    private var dataSource: UICollectionViewDiffableDataSource<Int, ChatListItem>!
    private var heightCache = ChatListHeightCache<ChatListItem>()

    private var currentInput: ChatListInput?
    private var appliedItems: [ChatListItem] = []
    private var appliedRows: [String: ChatRow] = [:]
    private var appliedInputs: [String: ChatRowInputs] = [:]
    private var lastLocaleId = Locale.current.identifier
    private var lastSent = 0
    private var lastDockIds: Set<String> = []
    private var consumedScrollIds: Set<UUID> = []

    /// Persistent child VC for the open card, keyed by `cardId` so `@State` survives reuse and scrolling.
    private var cardHost: UIHostingController<AnyView>?
    private var cardHostId: String?

    private var mode: ChatListAnchorMode<ChatListItem> = .follow
    private var atEnd = true
    private var cardInSight = false
    private var readingCard = false
    private var lastOffsetY: CGFloat = 0
    /// The offset the last time the chat was at the bottom. Leaving the bottom compares with it, not with the last
    /// scroll event: a slow drag moves less than 0.5 pt per event at 120 Hz and never counted as leaving, so the
    /// chat stayed in follow and threw the person back to the bottom on the next update.
    private var bottomRefY: CGFloat = 0
    private var didInitialBottomPin = false
    private var widthResizeAnchor: ChatListCapturedAnchor<AnyHashable>?
    private var ignoringScroll = false
    private var inSwiftUIUpdate = false

    /// The list runs under the status bar and the top bar (its own `topInset` keeps the rows clear of them). Without
    /// this a cell there gets the part of it under the bars as safe area, and the SwiftUI cell host counts it in the
    /// row's height: a row grew by up to the bars' height at the top of the screen and shrank step by step while it
    /// slid down, moving every row under the finger. So nothing inside the list has a safe area.
    override func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        let a = additionalSafeAreaInsets
        let inherited = UIEdgeInsets(
            top: view.safeAreaInsets.top - a.top, left: view.safeAreaInsets.left - a.left,
            bottom: view.safeAreaInsets.bottom - a.bottom, right: view.safeAreaInsets.right - a.right
        )
        let cancel = UIEdgeInsets(top: -inherited.top, left: -inherited.left, bottom: -inherited.bottom, right: -inherited.right)
        if cancel != a { additionalSafeAreaInsets = cancel }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .clear

        collectionView.translatesAutoresizingMaskIntoConstraints = false
        collectionView.backgroundColor = .clear
        collectionView.contentInsetAdjustmentBehavior = .never
        collectionView.keyboardDismissMode = .interactive
        collectionView.allowsSelection = false
        collectionView.alwaysBounceVertical = true
        collectionView.alwaysBounceHorizontal = false
        collectionView.selfSizingInvalidation = .enabled
        collectionView.accessibilityIdentifier = "chatList"
        // A tap on the status bar or on the selected Chats tab must not throw the chat up to its oldest loaded row
        // (ChatScroll.scrollsToTop): the way back to the newest is the ↓ button above the reply box.
        collectionView.scrollsToTop = ChatScroll.scrollsToTop
        collectionView.delegate = self

        view.addSubview(collectionView)
        NSLayoutConstraint.activate([
            collectionView.topAnchor.constraint(equalTo: view.topAnchor),
            collectionView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            collectionView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            collectionView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])

        layout.onMeasured = { [weak self] anyId, height in
            guard let self, let item = anyId as? ChatListItem else { return }
            let width = self.layout.geometry.itemWidth
            guard width > 0 else { return }
            self.heightCache.store(
                item,
                height: height,
                width: width,
                sizeCategory: self.traitCollection.preferredContentSizeCategory,
                localeId: self.lastLocaleId
            )
        }

        collectionView.onWillChangeBounds = { [weak self] oldSize, newSize in
            self?.willChangeBounds(from: oldSize, to: newSize)
        }
        collectionView.onDidChangeBounds = { [weak self] oldSize, newSize in
            self?.didChangeBounds(from: oldSize, to: newSize)
        }

        configureDataSource()

        _ = registerForTraitChanges([UITraitPreferredContentSizeCategory.self, UITraitLegibilityWeight.self]) { (self: ChatListController, _: UITraitCollection) in
            self.handleTypographyChange()
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        if let input = currentInput {
            applyInsets(topInset: input.topInset)
        }
        if !didInitialBottomPin, collectionView.bounds.height > 0, !appliedItems.isEmpty {
            didInitialBottomPin = true
            collectionView.layoutIfNeeded()
            setOffsetWithoutNotifying(layout.geometry.maxY)
            mode = .follow
            syncLayoutAnchor()
            updateGeometryCallbacks()
        }
    }

    override func preferredContentSizeDidChange(forChildContentContainer container: UIContentContainer) {
        super.preferredContentSizeDidChange(forChildContentContainer: container)
        guard let host = cardHost, container === host, let cardId = cardHostId else { return }
        let targetWidth = layout.geometry.itemWidth
        guard targetWidth > 0 else { return }
        let measured = host.sizeThatFits(in: CGSize(width: targetWidth, height: UIView.layoutFittingExpandedSize.height))
        let h = max(1, ceil(measured.height))
        let item = ChatListItem.card(cardId)
        heightCache.store(
            item,
            height: h,
            width: targetWidth,
            sizeCategory: traitCollection.preferredContentSizeCategory,
            localeId: lastLocaleId
        )
        if let idx = layout.geometry.index(of: AnyHashable(item)) {
            layout.setExplicitHeight(h, forItemAt: idx)
            updateGeometryCallbacks()
        }
    }

    // MARK: - Data source

    private func configureDataSource() {
        let rowReg = UICollectionView.CellRegistration<ChatHostedCell, String> { [weak self] cell, _, rowId in
            guard let self, let input = self.currentInput, let row = input.rows[rowId] else {
                cell.contentConfiguration = nil
                return
            }
            let rowInputs = input.inputs[rowId] ?? ChatRowInputs()
            let actions = input.actions
            let env = input.env
            cell.contentConfiguration = UIHostingConfiguration {
                // `.id`: a reused cell starts the row's own SwiftUI state fresh (open folds, measured widths), not
                // the previous row's.
                ChatCellRoot(env: env, still: true) {
                    ChatRowCell(row: row, inputs: rowInputs, actions: actions).id(rowId)
                }
            }
            .margins(.all, 0)
            .minSize(width: 0, height: 0)
            .background(.clear)
        }

        let streamReg = UICollectionView.CellRegistration<ChatHostedCell, Void> { [weak self] cell, _, _ in
            guard let self, let input = self.currentInput else {
                cell.contentConfiguration = nil
                return
            }
            cell.contentConfiguration = UIHostingConfiguration {
                ChatStreamCellView(live: input.live, env: input.env)
            }
            .margins(.all, 0)
            .minSize(width: 0, height: 0)
            .background(.clear)
        }

        let tailReg = UICollectionView.CellRegistration<ChatHostedCell, ChatListItem> { [weak self] cell, _, item in
            guard let self, let input = self.currentInput else {
                cell.contentConfiguration = nil
                return
            }
            let env = input.env
            let view = input.tail(item)
            cell.contentConfiguration = UIHostingConfiguration {
                ChatCellRoot(env: env, still: true) { view.id(item) }
            }
            .margins(.all, 0)
            .minSize(width: 0, height: 0)
            .background(.clear)
        }

        let cardReg = UICollectionView.CellRegistration<ChatCardHostCell, String> { [weak self] cell, _, _ in
            guard let self, let host = self.cardHost else { return }
            cell.attach(host.view)
        }

        dataSource = UICollectionViewDiffableDataSource<Int, ChatListItem>(collectionView: collectionView) { cv, indexPath, item in
            switch item {
            case let .row(id):
                return cv.dequeueConfiguredReusableCell(using: rowReg, for: indexPath, item: id)
            case .stream:
                return cv.dequeueConfiguredReusableCell(using: streamReg, for: indexPath, item: ())
            case .skeleton, .loadFailed, .working, .limit, .resume, .replyArchive:
                return cv.dequeueConfiguredReusableCell(using: tailReg, for: indexPath, item: item)
            case let .card(id):
                return cv.dequeueConfiguredReusableCell(using: cardReg, for: indexPath, item: id)
            }
        }
    }

    // MARK: - Updates from SwiftUI

    func update(_ input: ChatListInput) {
        inSwiftUIUpdate = true
        defer { inSwiftUIUpdate = false }
        let wasSkeleton = appliedItems.contains(.skeleton)
        let prevInput = currentInput
        currentInput = input

        if input.env.locale.identifier != lastLocaleId {
            lastLocaleId = input.env.locale.identifier
            heightCache.markAllStale()
        }

        applyInsets(topInset: input.topInset)
        syncCardHost(input)

        let itemsChanged = input.items != appliedItems
        let changedRows = Perf.interval("chat list diff") {
            ChatListItems.changedRows(
                in: input.items,
                oldRows: appliedRows,
                newRows: input.rows,
                oldInputs: appliedInputs,
                newInputs: input.inputs
            )
        }
        if !changedRows.isEmpty {
            heightCache.markStale(changedRows)
        }

        if itemsChanged {
            let captured = layout.geometry.captureAnchor(mode: erasedMode(mode), offsetY: collectionView.contentOffset.y)
            layout.captureAnchor(mode: erasedMode(mode))
            let oldMaxY = layout.geometry.maxY
            let heights = input.items.map { initialHeight(for: $0, in: input) }
            layout.setItems(input.items.map(AnyHashable.init), heights: heights, measured: measuredFlags(input.items))

            var snap = NSDiffableDataSourceSnapshot<Int, ChatListItem>()
            snap.appendSections([0])
            snap.appendItems(input.items, toSection: 0)
            let oldSet = Set(appliedItems)
            let newSet = Set(input.items)
            let toReconfigure = Array(Set(changedRows + visibleTailItems(in: input.items)))
                .filter { oldSet.contains($0) && newSet.contains($0) }
            if !toReconfigure.isEmpty {
                snap.reconfigureItems(toReconfigure)
            }

            let crossDissolve = wasSkeleton && !input.items.contains(.skeleton) && !UIAccessibility.isReduceMotionEnabled
            Perf.interval("chat list apply") {
                if crossDissolve {
                    UIView.transition(with: collectionView, duration: 0.2, options: .transitionCrossDissolve) {
                        self.dataSource.apply(snap, animatingDifferences: false)
                    }
                } else {
                    dataSource.apply(snap, animatingDifferences: false)
                }
            }

            // If UIKit's non-animated apply did not invoke targetContentOffset, apply the captured anchor directly.
            if layout.consumeCapturedAnchor() != nil, didInitialBottomPin {
                let moving = layout.interacting
                let targetY = layout.geometry.targetOffsetY(
                    for: captured,
                    proposedY: collectionView.contentOffset.y,
                    interacting: moving,
                    oldMaxY: oldMaxY
                )
                // While the person drags or the list glides, only shift by what changed (no clamp): a jump to an
                // absolute place stopped the bounce and threw a slow drag back.
                if !moving || abs(targetY - collectionView.contentOffset.y) > 0.5 {
                    setOffsetWithoutNotifying(targetY, clamp: !moving)
                }
            }
            appliedItems = input.items
        } else {
            let toReconfigure = changedRows + visibleTailItems(in: input.items)
            if !toReconfigure.isEmpty {
                var snap = dataSource.snapshot()
                let existing = Set(snap.itemIdentifiers)
                let valid = Array(Set(toReconfigure)).filter { existing.contains($0) }
                if !valid.isEmpty {
                    snap.reconfigureItems(valid)
                    Perf.interval("chat list apply") {
                        dataSource.apply(snap, animatingDifferences: false)
                    }
                }
            }
        }

        appliedRows = input.rows
        appliedInputs = input.inputs

        // First non-empty layout: pin bottom before drawing.
        if !didInitialBottomPin, collectionView.bounds.height > 0, !appliedItems.isEmpty {
            didInitialBottomPin = true
            collectionView.layoutIfNeeded()
            setOffsetWithoutNotifying(layout.geometry.maxY)
            mode = .follow
            syncLayoutAnchor()
        }

        // Own send: return to follow and scroll to the newest row.
        if prevInput != nil, input.sent != lastSent {
            lastSent = input.sent
            scroll(.init(kind: .bottom(animated: true)))
        } else {
            lastSent = input.sent
        }

        // New card opened while following: if taller than the chat, show from its top (`ChatScroll.cardTop`).
        let newCard = !input.dockIds.isEmpty && input.dockIds != lastDockIds
        lastDockIds = input.dockIds
        if prevInput != nil, newCard, atEnd, let cid = input.cardId {
            collectionView.layoutIfNeeded()
            let item = ChatListItem.card(cid)
            if let idx = layout.geometry.index(of: AnyHashable(item)) {
                let frame = layout.geometry.frame(at: idx)
                let visibleH = layout.geometry.visibleHeight
                if ChatScroll.cardTop(offsetTop: frame.minY, height: frame.height, clientHeight: visibleH) != nil {
                    scroll(.init(kind: .cardTop(id: cid, animated: true)))
                }
            }
        }

        // One-shot explicit scroll requests (pill tap, card jump, quote jump, find step, demo hooks).
        if let req = input.scrollRequest, !consumedScrollIds.contains(req.id) {
            consumedScrollIds.insert(req.id)
            scroll(req)
            let id = req.id
            notifySwiftUI { $0.onConsumedScroll(id) }
        }

        updateGeometryCallbacks()
        debugState()
    }

    private func applyInsets(topInset: CGFloat) {
        let top = topInset + layout.geometry.verticalPadding
        let bottom = layout.geometry.bottom
        let insetChanged = abs(collectionView.contentInset.top - top) > 0.5 || abs(collectionView.contentInset.bottom - bottom) > 0.5
        if insetChanged {
            let captured = didInitialBottomPin
                ? layout.geometry.captureAnchor(mode: erasedMode(mode), offsetY: collectionView.contentOffset.y)
                : nil
            collectionView.contentInset = UIEdgeInsets(top: top, left: 0, bottom: bottom, right: 0)
            collectionView.verticalScrollIndicatorInsets = UIEdgeInsets(top: topInset, left: 0, bottom: 0, right: 0)
            layout.updateContainer(boundsSize: collectionView.bounds.size, topInset: topInset)
            if let captured {
                let targetY = layout.geometry.targetOffsetY(for: captured, proposedY: collectionView.contentOffset.y)
                setOffsetWithoutNotifying(targetY)
            }
        } else {
            layout.updateContainer(boundsSize: collectionView.bounds.size, topInset: topInset)
        }
    }

    private func syncCardHost(_ input: ChatListInput) {
        guard let cardId = input.cardId, let builder = input.card else {
            if let host = cardHost {
                host.willMove(toParent: nil)
                host.view.removeFromSuperview()
                host.removeFromParent()
                cardHost = nil
                cardHostId = nil
            }
            return
        }
        let wrapped = AnyView(ChatCellRoot(env: input.env) { builder() })
        if let host = cardHost, cardHostId == cardId {
            host.rootView = wrapped
        } else {
            if let old = cardHost {
                old.willMove(toParent: nil)
                old.view.removeFromSuperview()
                old.removeFromParent()
            }
            let host = UIHostingController(rootView: wrapped)
            host.sizingOptions = [.preferredContentSize, .intrinsicContentSize]
            host.view.backgroundColor = .clear
            addChild(host)
            host.didMove(toParent: self)
            cardHost = host
            cardHostId = cardId
        }
    }

    private func visibleTailItems(in items: [ChatListItem]) -> [ChatListItem] {
        let visible = Set(collectionView.indexPathsForVisibleItems.compactMap { dataSource.itemIdentifier(for: $0) })
        return items.filter { $0.isTail && visible.contains($0) }
    }

    /// Which items' heights are real measurements (exact cache hits), so a first measurement at the top of the
    /// view grows upward (`ChatListGeometry.updateHeight`).
    private func measuredFlags(_ items: [ChatListItem]) -> [Bool] {
        let width = layout.geometry.itemWidth
        let cat = traitCollection.preferredContentSizeCategory
        return items.map { heightCache.isMeasured($0, width: width, sizeCategory: cat, localeId: lastLocaleId) }
    }

    private func initialHeight(for item: ChatListItem, in input: ChatListInput) -> CGFloat {
        let width = layout.geometry.itemWidth
        let cat = traitCollection.preferredContentSizeCategory
        if let hit = heightCache.lookup(item, width: width, sizeCategory: cat, localeId: lastLocaleId) {
            return hit.height
        }
        switch item {
        case .stream:
            return input.live.shown.isEmpty ? 0 : 48
        case .skeleton:
            return 320
        case .loadFailed:
            return 120
        case .working, .limit, .resume, .replyArchive:
            return 36
        case .card:
            if let host = cardHost, width > 0 {
                let s = host.sizeThatFits(in: CGSize(width: width, height: UIView.layoutFittingExpandedSize.height))
                if s.height > 1 { return s.height }
            }
            return 220
        case let .row(id):
            guard let row = input.rows[id] else { return 48 }
            return ChatListEstimate.height(for: row, itemWidth: width > 0 ? width : 358)
        }
    }

    // MARK: - Bounds & typography changes

    private func willChangeBounds(from oldSize: CGSize, to newSize: CGSize) {
        if abs(oldSize.width - newSize.width) > 0.5 {
            widthResizeAnchor = layout.geometry.captureAnchor(mode: erasedMode(mode), offsetY: collectionView.contentOffset.y)
            heightCache.markAllStale()
            if let input = currentInput {
                let oldWidth = layout.geometry.itemWidth
                layout.updateContainer(boundsSize: newSize, topInset: input.topInset)
                if abs(layout.geometry.itemWidth - oldWidth) > 0.5 {
                    let heights = appliedItems.map { initialHeight(for: $0, in: input) }
                    layout.setItems(appliedItems.map(AnyHashable.init), heights: heights, measured: measuredFlags(appliedItems))
                }
            }
        }
    }

    private func didChangeBounds(from oldSize: CGSize, to newSize: CGSize) {
        guard didInitialBottomPin else { return }
        if abs(oldSize.width - newSize.width) > 0.5 {
            collectionView.layoutIfNeeded()
            if let anchor = widthResizeAnchor {
                widthResizeAnchor = nil
                let targetY = layout.geometry.targetOffsetY(for: anchor, proposedY: collectionView.contentOffset.y)
                setOffsetWithoutNotifying(targetY)
            }
        } else if abs(oldSize.height - newSize.height) > 0.5 {
            layout.updateContainer(boundsSize: newSize, topInset: currentInput?.topInset ?? 0)
            if case .follow = mode {
                // Runs inside the keyboard / composer animation context so the bottom rides with the keyboard.
                setOffsetWithoutNotifying(layout.geometry.maxY)
            }
        }
        updateGeometryCallbacks()
    }

    private func handleTypographyChange() {
        let anchor = layout.geometry.captureAnchor(mode: erasedMode(mode), offsetY: collectionView.contentOffset.y)
        heightCache.markAllStale()
        layout.invalidateLayout()
        collectionView.layoutIfNeeded()
        let targetY = layout.geometry.targetOffsetY(for: anchor, proposedY: collectionView.contentOffset.y)
        setOffsetWithoutNotifying(targetY)
        updateGeometryCallbacks()
    }

    // MARK: - Programmatic scroll & far-jump rule (§4.6)

    private func scroll(_ request: ChatScrollRequest) {
        let allowAnim = !UIAccessibility.isReduceMotionEnabled
        switch request.kind {
        case let .bottom(animated):
            mode = .follow
            syncLayoutAnchor()
            setAtEndIfNeeded(true)
            let targetY = layout.geometry.maxY
            if animated && allowAnim && isShortAndMeasured(to: targetY) {
                collectionView.setContentOffset(CGPoint(x: 0, y: targetY), animated: true)
            } else {
                // Two-phase settle for long unmeasured jumps to the bottom.
                for _ in 0 ..< 3 {
                    setOffsetWithoutNotifying(layout.geometry.maxY)
                    collectionView.layoutIfNeeded()
                }
            }
            updateGeometryCallbacks()

        case .top:
            mode = .hold(appliedItems.first ?? .stream)
            syncLayoutAnchor()
            setAtEndIfNeeded(false)
            setOffsetWithoutNotifying(layout.geometry.minY)
            updateGeometryCallbacks()

        case let .item(id, alignment, animated):
            jumpTo(item: .row(id), alignment: alignment, animated: animated && allowAnim)

        case let .cardTop(id, animated):
            jumpTo(item: .card(id), alignment: .top(gap: 12), animated: animated && allowAnim)
        }
    }

    private func jumpTo(item: ChatListItem, alignment: ChatListJumpAlignment, animated: Bool) {
        guard let idx = layout.geometry.index(of: AnyHashable(item)) else { return }
        let targetY = layout.geometry.targetOffsetY(forItemAt: idx, alignment: alignment)
        if animated && isShortAndMeasured(to: targetY) {
            mode = .hold(item)
            syncLayoutAnchor()
            collectionView.setContentOffset(CGPoint(x: 0, y: targetY), animated: true)
            return
        }
        // Far-jump two-phase pinned anchor: jump from estimates, measure visible cells up to 3 passes while pinned.
        let wantedScreenY = layout.geometry.screenY(forItemAt: idx, alignment: alignment)
        mode = .pinned(id: item, screenY: wantedScreenY)
        syncLayoutAnchor()
        setOffsetWithoutNotifying(targetY)
        for _ in 0 ..< 3 {
            collectionView.layoutIfNeeded()
            if let cur = layout.geometry.index(of: AnyHashable(item)) {
                let corrected = layout.geometry.clamp(layout.geometry.frameY(at: cur) - wantedScreenY)
                if abs(corrected - collectionView.contentOffset.y) > 0.5 {
                    setOffsetWithoutNotifying(corrected)
                }
            }
        }
        let isAtEnd = layout.geometry.atBottom(offsetY: collectionView.contentOffset.y)
        mode = isAtEnd ? .follow : .hold(item)
        setAtEndIfNeeded(isAtEnd)
        syncLayoutAnchor()
        updateGeometryCallbacks()
    }

    private func isShortAndMeasured(to targetY: CGFloat) -> Bool {
        let dist = abs(targetY - collectionView.contentOffset.y)
        guard dist <= max(1, layout.geometry.visibleHeight) * 2 else { return false }
        let width = layout.geometry.itemWidth
        let cat = traitCollection.preferredContentSizeCategory
        let minRectY = min(collectionView.contentOffset.y, targetY) + layout.geometry.top
        let maxRectY = max(collectionView.contentOffset.y, targetY) + collectionView.bounds.height
        let range = layout.geometry.indices(in: CGRect(x: 0, y: minRectY, width: max(1, width), height: max(1, maxRectY - minRectY)))
        for i in range where i < appliedItems.count {
            let item = appliedItems[i]
            if case .stream = item { continue }
            if !heightCache.isMeasured(item, width: width, sizeCategory: cat, localeId: lastLocaleId) {
                return false
            }
        }
        return true
    }

    // MARK: - UIScrollViewDelegate & geometry callbacks

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        guard !ignoringScroll, didInitialBottomPin else { return }
        let newY = scrollView.contentOffset.y
        let isAt = layout.geometry.atBottom(offsetY: newY)
        let byPerson = scrollView.isTracking || scrollView.isDragging || scrollView.isDecelerating
        let refY = atEnd ? bottomRefY : lastOffsetY
        if let flipped = ChatScroll.bottomChange(wasAt: atEnd, isAt: isAt, oldY: refY, newY: newY, byPerson: byPerson) {
            setAtEndIfNeeded(flipped)
        }
        if isAt { bottomRefY = newY }
        if byPerson, newY + scrollView.adjustedContentInset.top < scrollView.bounds.height { notifySwiftUI { $0.onNearTop() } }
        lastOffsetY = newY
        updateGeometryCallbacks()
        updateAnchorFromScroll()
        debugState()
    }

    /// DEBUG: the list's scroll state as the collection view's accessibility value, for the UI tests' logs.
    private func debugState() {
        #if DEBUG
        let g = layout.geometry
        let m: String
        switch mode {
        case .follow: m = "follow"
        case .hold: m = "hold"
        case .pinned: m = "pinned"
        }
        collectionView.accessibilityValue = String(
            format: "y=%.0f min=%.0f max=%.0f h=%.0f n=%d meas=%d %@ end=%d drag=%d",
            collectionView.contentOffset.y, g.minY, g.maxY, g.contentHeight, g.items.count,
            g.measured.filter { $0 }.count, m, atEnd ? 1 : 0, collectionView.isDragging ? 1 : 0
        ) + " first=\(g.firstVisibleIndex(offsetY: collectionView.contentOffset.y).map { "\($0)/\(g.items[$0].base)" } ?? "-")"
            + " log=" + layout.heightLog.suffix(8).joined(separator: " ")
        #endif
    }

    /// A tap on the status bar scrolls to the oldest row: that leaves the bottom like a drag does (UIKit's own
    /// animation is not "by the person" in `scrollViewDidScroll`), so new rows no longer pull the chat back.
    func scrollViewShouldScrollToTop(_ scrollView: UIScrollView) -> Bool {
        setAtEndIfNeeded(false)
        mode = .hold(appliedItems.first ?? .stream)
        syncLayoutAnchor()
        return true
    }

    func scrollViewDidScrollToTop(_ scrollView: UIScrollView) {
        let isAt = layout.geometry.atBottom(offsetY: scrollView.contentOffset.y)
        setAtEndIfNeeded(isAt)
        updateGeometryCallbacks()
        updateAnchorFromScroll()
    }

    func scrollViewDidEndScrollingAnimation(_ scrollView: UIScrollView) {
        let isAt = layout.geometry.atBottom(offsetY: scrollView.contentOffset.y)
        setAtEndIfNeeded(isAt)
        updateGeometryCallbacks()
        updateAnchorFromScroll()
    }

    private func updateAnchorFromScroll() {
        if atEnd {
            mode = .follow
        } else if readingCard, let cid = cardHostId {
            mode = .hold(.card(cid))
        } else if let firstIdx = layout.geometry.firstVisibleIndex(offsetY: collectionView.contentOffset.y),
                  firstIdx < appliedItems.count {
            mode = .hold(appliedItems[firstIdx])
        }
        syncLayoutAnchor()
    }

    private func updateGeometryCallbacks() {
        guard let input = currentInput else { return }
        let visibleH = layout.geometry.visibleHeight
        var nextInSight = false
        var nextReading = false
        if let cid = input.cardId, let idx = layout.geometry.index(of: AnyHashable(ChatListItem.card(cid))) {
            let cardTopInView = layout.geometry.frameY(at: idx) - (collectionView.contentOffset.y + layout.geometry.top)
            nextInSight = cardTopInView < visibleH
            nextReading = ChatScroll.readingCard(cardTop: cardTopInView, sightLine: visibleH)
        }
        if nextInSight != cardInSight {
            cardInSight = nextInSight
            notifySwiftUI { $0.onCardInSightChanged(nextInSight) }
        }
        if nextReading != readingCard {
            readingCard = nextReading
            notifySwiftUI { $0.onReadingCardChanged(nextReading) }
        }
    }

    private func setAtEndIfNeeded(_ next: Bool) {
        guard next != atEnd else { return }
        atEnd = next
        notifySwiftUI { $0.onAtEndChanged(next) }
    }

    /// Defers SwiftUI state writes when invoked synchronously inside `updateUIViewController`.
    private func notifySwiftUI(_ call: @escaping (ChatListInput) -> Void) {
        if inSwiftUIUpdate {
            DispatchQueue.main.async { [weak self] in
                guard let self, let input = self.currentInput else { return }
                call(input)
            }
        } else if let input = currentInput {
            call(input)
        }
    }

    private func setOffsetWithoutNotifying(_ y: CGFloat, clamp: Bool = true) {
        let clamped = clamp ? layout.geometry.clamp(y) : y
        ignoringScroll = true
        collectionView.contentOffset = CGPoint(x: 0, y: clamped)
        lastOffsetY = clamped
        if layout.geometry.atBottom(offsetY: clamped) { bottomRefY = clamped }
        ignoringScroll = false
    }

    private func syncLayoutAnchor() {
        layout.anchorMode = erasedMode(mode)
    }

    private func erasedMode(_ m: ChatListAnchorMode<ChatListItem>) -> ChatListAnchorMode<AnyHashable> {
        switch m {
        case .follow: return .follow
        case let .hold(item): return .hold(AnyHashable(item))
        case let .pinned(item, screenY): return .pinned(id: AnyHashable(item), screenY: screenY)
        }
    }
}
