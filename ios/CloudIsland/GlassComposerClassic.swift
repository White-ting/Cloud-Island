import UIKit
import WebKit

/// 云岛 App 的输入框：换成系统的液态玻璃，接的是云岛网页。
/// App 管：打字（系统原生输入框）、跟着键盘走（keyboardLayoutGuide）、发送 / 停止、「说话」胶囊、模型胶囊（系统菜单换模型和思考强度）。
/// 网页管：＋（相机、照片、文件那张）、动作、麦克风录音，点了就替你按网页里那颗。
/// 挂图：打字那行上面一排原生小方块（网页给的预览图 data:），× 拿掉；special 现在一直是 false。
/// 录音（发语音也是）：打字那行换成「取消 · 红点计时」，右下角是发送；录音、计时还是网页在做（#micBtn / #recX）。
/// 动作（点了动作就不是原生的了）：原生自己在打字那行上面多一行斜体的动作栏，字同步进网页的 #abox。
/// 打的字随手同步进网页的 #box（草稿、发不出去退回来的字都接得住）。
/// 网页的 #foot 不藏：里面的输入卡藏起来，底下垫出原生输入框那么高——压缩那行、引用条还站在它上面，Clawd 的地面也就是原生输入框的上沿。
@available(iOS 26.0, *)
final class GlassComposerClassic: NSObject, WKScriptMessageHandler, UITextViewDelegate {
    private weak var webView: WKWebView?
    private weak var box: UIView?
    private let card: UIVisualEffectView
    private let text = UITextView()
    private let actField = UITextField()       // 动作栏（开着动作时才有高度）
    private var actH: NSLayoutConstraint!
    private var acting = false
    private let recRow = UIStackView()
    private let recLabel = UILabel()
    private let recCancel = UIButton(type: .system)
    private let wave = RecWaveClassic()
    private var pillNow = ""
    private var recording = false
    private let attStrip = UIScrollView()
    private let attStack = UIStackView()
    private var attH: NSLayoutConstraint!
    private var attSig = ""
    private var attCount = 0
    private let placeholder = UILabel()
    private let plus = UIButton(type: .system)
    private let act = UIButton(type: .system)    // 动作：整句当动作发（网页 #actBtn）
    private let call = UIButton(type: .system)   // 「说话」：打电话（网页 #send 空着时）
    private let model = UIButton(type: .system)  // 模型胶囊（网页报 mi.on 时才显示；公开版网页没有换模型，一直藏着）
    private let mic = UIButton(type: .system)
    private let sendBtn = UIButton(type: .system)
    // 「说话」胶囊和发送键是同一块（morph），右边不动、宽度收放（照 Claude 官方 App 录屏逐帧量的数）
    private let morph = UIView()
    private var morphW: NSLayoutConstraint!
    private var talkShown: Bool?
    private var talkColors = ""
    private var textH: NSLayoutConstraint!
    private var busy = false
    private var hidden = true
    private var loadObs: NSKeyValueObservation?   // 网页重新加载时先藏起来
    private var lastBottom = -1.0
    private var cardBottom: NSLayoutConstraint!   // 输入栏贴着键盘上沿；表情面板开着时往上挪到面板上面
    private var stkOn = false
    private var stkH = 0.0
    private var lastBoot = ""
    private var special = false
    private var mi: [String: Any] = [:]           // 网页报来的模型信息：on、model、effort、models、efforts
    private var accentNow = UIColor(red: 0.25, green: 0.47, blue: 0.77, alpha: 1)
    private var inkNow = UIColor.white

    static let script = """
    (() => {
      if (window.__ydComp) return; window.__ydComp = true;
      const st = document.createElement('style');
      st.textContent = 'html.yd-comp #inp { display: none !important; }'
        + 'html.yd-comp #foot { margin-bottom: 0 !important; padding-bottom: var(--yd-bottom, 110px) !important; }';
      document.head.appendChild(st);
      const root = document.documentElement, q = (s) => document.querySelector(s);
      window.__ydStkNative = true;   // 这版原生会挪到表情面板上面，网页不用再藏输入栏
      window.__ydIns = true;         // 这版原生收 'ins:字'，插到输入框光标处（挑表情包用）
      const special = () => false;   // 动作、录音、挂图都原生了；留着这个口子，以后有原生做不了的再用
      const attsNow = () => { try { return atts.map(a => ({ k: a.kind, t: a.thumb || (a.kind === 'img' && /^data:/.test(a.url) ? a.url : ''), n: a.name || '', u: a.up == null ? -2 : a.up, e: a.err ? 1 : 0 })); } catch (e) { return []; } };
      let last = '', pend = false, wasSp = false;
      const boot = Math.random().toString(36).slice(2);   // 每次页面（重新）加载都不一样：App 看到变了就重报输入框高度
      const post = () => {
        pend = false;
        const B = document.body, sp = special(), wel = q('#wel');
        root.classList.toggle('yd-comp', !sp);
        if (sp && !wasSp) { try { boxFit(); } catch (e) {} }
        wasSp = sp;
        let ui = {}; try { ui = window.__ydUi ? __ydUi() : {}; } catch (e) {}
        let mi = {}; try { mi = window.__ydModelInfo ? __ydModelInfo() : {}; } catch (e) {}
        const hidden = sp || !B.classList.contains('in') || !(wel && wel.classList.contains('go')) || !!ui.nav || !!ui.sub
          || B.classList.contains('adding') || (B.classList.contains('calling') && !B.classList.contains('callmin')) || B.classList.contains('ringing') || B.classList.contains('guest')
          || !!q('#dlg.on') || !!q('.pk-pop') || !!q('#wdraw.on') || !!q('#avCrop') || document.body.classList.contains('pvon') || root.classList.contains('boot');
        const se = q('#send'), cs = se ? getComputedStyle(se) : null, bs = getComputedStyle(B);
        const s = JSON.stringify({ boot, hidden, busy: B.classList.contains('busy'), special: sp, acting: B.classList.contains('acting'), act: (q('#abox') || {}).value || '', rec: B.classList.contains('rec'), recT: (q('#recbar b') || {}).textContent || '', atts: attsNow(),
          pill: mi.on ? ((q('#mpill') || {}).textContent || '') : '', mi,
          box: (q('#box') || {}).value || '', ph: (q('#box') || {}).placeholder || '', dark: /\\bth-d\\b/.test(B.className),
          stk: B.classList.contains('stk'), stkH: q('#stkp') ? Math.round(q('#stkp').getBoundingClientRect().height) : 0,
          accent: bs.getPropertyValue('--c-me').trim(), ink: bs.getPropertyValue('--c-meink').trim(),
          talk: B.classList.contains('typed') || B.classList.contains('busy') || !cs ? '' : cs.backgroundColor + '|' + cs.color });
        if (s !== last) { last = s; window.webkit.messageHandlers.ccwComp.postMessage(s); }
      };
      const soon = () => { if (!pend) { pend = true; requestAnimationFrame(post); } };
      new MutationObserver(soon).observe(root, { attributes: true, subtree: true, attributeFilter: ['class'] });
      new MutationObserver(soon).observe(document.body, { childList: true, subtree: true, characterData: true });
      setInterval(post, 400);
      window.__ydBottom = (bottom, stick) => {
        root.style.setProperty('--yd-bottom', bottom + 'px');
        if (stick) { const l = q('#log'); if (l) requestAnimationFrame(() => { l.scrollTop = l.scrollHeight; }); }
      };
      window.__ydRepost = () => { last = ''; post(); };
      post();
    })();
    """

    init(webView: WKWebView, in box: UIView) {
        self.webView = webView
        self.box = box
        let g = UIGlassEffect(style: .regular)
        g.isInteractive = true
        card = UIVisualEffectView(effect: g)
        super.init()
        let ctl = webView.configuration.userContentController
        // 刚打开时先闪一下网页版的输入框。网页一开始加载就先藏起来（下面那段要等网页脚本跑完才轮到）
        ctl.addUserScript(WKUserScript(source: "(() => { const d = document.documentElement; d.classList.add('yd-comp'); const st = document.createElement('style'); st.textContent = 'html.yd-comp #inp { display: none !important; } html.yd-comp #foot { margin-bottom: 0 !important; padding-bottom: var(--yd-bottom, 110px) !important; }'; d.appendChild(st); })();", injectionTime: .atDocumentStart, forMainFrameOnly: true))
        ctl.addUserScript(WKUserScript(source: Self.script, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        ctl.add(WeakHandler(self), name: "ccwComp")
        // App 从后台回来、页面被系统重新加载时：一开始加载就先藏，加载完让网页再报一次（别压在开屏上）
        loadObs = webView.observe(\.isLoading, options: [.new]) { [weak self] wv, _ in
            DispatchQueue.main.async {
                guard let self = self else { return }
                if wv.isLoading {
                    if !self.hidden {
                        self.hidden = true
                        self.text.resignFirstResponder()
                        self.card.alpha = 0
                        self.card.isUserInteractionEnabled = false
                    }
                } else {
                    wv.evaluateJavaScript("window.__ydRepost && window.__ydRepost()")
                }
            }
        }
        build(in: box)
    }

    // MARK: 搭界面

    private func circle(_ b: UIButton, _ symbol: String) {
        var c = UIButton.Configuration.filled()
        c.image = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 16, weight: .medium))
        c.baseBackgroundColor = .tertiarySystemFill
        c.baseForegroundColor = .label
        c.cornerStyle = .capsule
        b.configuration = c
        b.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([b.widthAnchor.constraint(equalToConstant: 36), b.heightAnchor.constraint(equalToConstant: 36)])
    }

    /// 抱抱图标：两颗心叠一点。左边一颗实心；右边一颗把重叠那块挖空再描边，看着是空心压在上面。做成模板图，颜色跟按钮走
    private static func hugImage() -> UIImage {
        let s: CGFloat = 0.72
        let r = UIGraphicsImageRenderer(size: CGSize(width: 32 * s, height: 28 * s))
        let img = r.image { ctx in
            let c = ctx.cgContext
            func heart(_ dx: CGFloat, _ dy: CGFloat) -> UIBezierPath {
                func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: (x + dx + 16) * s, y: (y + dy + 14) * s) }
                let p = UIBezierPath()
                p.move(to: pt(0, 7.5))
                p.addCurve(to: pt(-9.5, -3.5), controlPoint1: pt(-6.5, 3), controlPoint2: pt(-9.5, 0))
                p.addCurve(to: pt(0, -5.2), controlPoint1: pt(-9.5, -8.5), controlPoint2: pt(-2, -9.5))
                p.addCurve(to: pt(9.5, -3.5), controlPoint1: pt(2, -9.5), controlPoint2: pt(9.5, -8.5))
                p.addCurve(to: pt(0, 7.5), controlPoint1: pt(9.5, 0), controlPoint2: pt(6.5, 3))
                p.close()
                p.lineWidth = 1.9 * s
                p.lineJoinStyle = .round
                return p
            }
            UIColor.black.setFill(); UIColor.black.setStroke()
            let a = heart(-4.5, 1); a.fill(); a.stroke()
            let b = heart(4.5, -1)
            c.setBlendMode(.clear); b.fill()
            c.setBlendMode(.normal); b.stroke()
        }
        return img.withRenderingMode(.alwaysTemplate)
    }

    private func capsule(_ b: UIButton, _ title: String, italic: Bool = false) {
        var c = UIButton.Configuration.filled()
        c.baseBackgroundColor = .tertiarySystemFill
        c.baseForegroundColor = .label
        c.cornerStyle = .capsule
        c.title = title
        c.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 13, bottom: 0, trailing: 13)
        c.titleLineBreakMode = .byTruncatingTail
        c.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { a in
            var a = a
            a.font = italic ? UIFont(descriptor: UIFont.systemFont(ofSize: 15).fontDescriptor.withSymbolicTraits(.traitItalic) ?? UIFont.systemFont(ofSize: 15).fontDescriptor, size: 15) : .systemFont(ofSize: 14)
            return a
        }
        b.configuration = c
        b.translatesAutoresizingMaskIntoConstraints = false
        b.heightAnchor.constraint(equalToConstant: 36).isActive = true
    }

    private func build(in box: UIView) {
        card.cornerConfiguration = .corners(radius: .fixed(24))
        card.alpha = 0
        card.translatesAutoresizingMaskIntoConstraints = false
        box.addSubview(card)
        let cv = card.contentView

        text.font = .systemFont(ofSize: 17)
        text.backgroundColor = .clear
        text.textContainerInset = UIEdgeInsets(top: 8, left: 0, bottom: 8, right: 0)
        text.textContainer.lineFragmentPadding = 0
        text.isScrollEnabled = false
        text.delegate = self
        text.translatesAutoresizingMaskIntoConstraints = false
        actField.font = UIFont(descriptor: UIFont.systemFont(ofSize: 16).fontDescriptor.withSymbolicTraits(.traitItalic) ?? UIFont.systemFont(ofSize: 16).fontDescriptor, size: 16)
        actField.textColor = .secondaryLabel
        actField.placeholder = "写一个动作…"
        actField.returnKeyType = .next
        actField.alpha = 0
        actField.translatesAutoresizingMaskIntoConstraints = false
        actField.addAction(UIAction { [weak self] _ in
            guard let self else { return }
            self.js("window.__ydAct && __ydAct(\(self.jsString(self.actField.text ?? "")))"); self.refreshSend()
        }, for: .editingChanged)
        actField.addAction(UIAction { [weak self] _ in self?.text.becomeFirstResponder() }, for: .editingDidEndOnExit)   // 回车 = 去写话
        placeholder.text = "说点什么…"
        placeholder.font = .systemFont(ofSize: 17)
        placeholder.textColor = .placeholderText
        placeholder.translatesAutoresizingMaskIntoConstraints = false

        circle(plus, "plus")
        circle(act, "heart")   // 「动作」换成抱抱的小图标——两颗心叠一点（你挑的 C：左实心、右空心压上去），单色跟着按钮的字色
        var hc = act.configuration
        hc?.image = Self.hugImage()
        act.configuration = hc
        capsule(model, "")
        model.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        model.showsMenuAsPrimaryAction = true
        model.menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] done in done(self?.modelMenu() ?? []) }])
        model.isHidden = true
        // 空着时右边是「说话」胶囊（点了打电话），一打字换成发送键。白天黑底白字、晚上白底黑字，网页报来颜色再跟着主题换
        var tc = UIButton.Configuration.filled()
        tc.baseBackgroundColor = UIColor { $0.userInterfaceStyle == .dark ? .white : .black }
        tc.baseForegroundColor = UIColor { $0.userInterfaceStyle == .dark ? .black : .white }
        tc.cornerStyle = .capsule
        tc.image = UIImage(systemName: "waveform", withConfiguration: UIImage.SymbolConfiguration(pointSize: 14, weight: .semibold))
        tc.imagePadding = 5
        tc.title = "说话"
        tc.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 13, bottom: 0, trailing: 15)
        tc.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { a in
            var a = a; a.font = .systemFont(ofSize: 15, weight: .semibold); return a
        }
        call.configuration = tc
        call.translatesAutoresizingMaskIntoConstraints = false
        call.heightAnchor.constraint(equalToConstant: 36).isActive = true
        circle(mic, "mic")
        var sc = UIButton.Configuration.filled()
        sc.image = UIImage(systemName: "arrow.up", withConfiguration: UIImage.SymbolConfiguration(pointSize: 16, weight: .bold))
        sc.cornerStyle = .capsule
        sendBtn.configuration = sc
        sendBtn.translatesAutoresizingMaskIntoConstraints = false
        morph.translatesAutoresizingMaskIntoConstraints = false
        morph.clipsToBounds = true
        morph.layer.cornerRadius = 18
        morph.layer.cornerCurve = .continuous
        morph.addSubview(call)
        morph.addSubview(sendBtn)
        morphW = morph.widthAnchor.constraint(equalToConstant: 36)
        NSLayoutConstraint.activate([
            morph.heightAnchor.constraint(equalToConstant: 36), morphW,
            call.leadingAnchor.constraint(equalTo: morph.leadingAnchor), call.centerYAnchor.constraint(equalTo: morph.centerYAnchor),
            sendBtn.topAnchor.constraint(equalTo: morph.topAnchor), sendBtn.bottomAnchor.constraint(equalTo: morph.bottomAnchor),
            sendBtn.leadingAnchor.constraint(equalTo: morph.leadingAnchor), sendBtn.trailingAnchor.constraint(equalTo: morph.trailingAnchor),
        ])

        plus.addAction(UIAction { [weak self] _ in self?.text.resignFirstResponder(); self?.press("#plusBtn") }, for: .touchUpInside)
        act.addAction(UIAction { [weak self] _ in self?.js("typeof actSet === 'function' && actSet(!document.body.classList.contains('acting'))") }, for: .touchUpInside)   // 网页记着开没开，报回来再换样子
        call.addAction(UIAction { [weak self] _ in self?.text.resignFirstResponder(); self?.press("#send") }, for: .touchUpInside)
        mic.addAction(UIAction { [weak self] _ in self?.handOver("#micBtn") }, for: .touchUpInside)
        sendBtn.addAction(UIAction { [weak self] _ in self?.tapSend() }, for: .touchUpInside)

        let spacer = UIView()
        spacer.setContentHuggingPriority(.init(1), for: .horizontal)
        let row = UIStackView(arrangedSubviews: [plus, act, model, spacer, mic, morph])
        row.axis = .horizontal
        row.spacing = 8
        row.alignment = .center
        row.translatesAutoresizingMaskIntoConstraints = false
        var rcc = UIButton.Configuration.plain()
        rcc.title = "取消"; rcc.baseForegroundColor = .secondaryLabel
        rcc.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 6, bottom: 0, trailing: 6)
        rcc.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { a in var a = a; a.font = .systemFont(ofSize: 16); return a }
        recCancel.configuration = rcc
        recCancel.addAction(UIAction { [weak self] _ in self?.press("#recX") }, for: .touchUpInside)
        recLabel.font = .monospacedDigitSystemFont(ofSize: 16, weight: .medium)
        recLabel.textColor = .systemRed
        wave.translatesAutoresizingMaskIntoConstraints = false
        wave.heightAnchor.constraint(equalToConstant: 30).isActive = true
        wave.setContentHuggingPriority(.init(1), for: .horizontal)
        recLabel.setContentHuggingPriority(.required, for: .horizontal)
        recCancel.setContentHuggingPriority(.required, for: .horizontal)
        [recCancel, wave, recLabel].forEach { recRow.addArrangedSubview($0) }
        recRow.axis = .horizontal; recRow.alignment = .center; recRow.spacing = 10
        recRow.isHidden = true
        recRow.translatesAutoresizingMaskIntoConstraints = false
        attStack.axis = .horizontal; attStack.spacing = 8; attStack.alignment = .top
        attStack.translatesAutoresizingMaskIntoConstraints = false
        attStrip.showsHorizontalScrollIndicator = false
        attStrip.clipsToBounds = true
        attStrip.translatesAutoresizingMaskIntoConstraints = false
        attStrip.addSubview(attStack)
        [attStrip, actField, text, placeholder, row, recRow].forEach { cv.addSubview($0) }

        textH = text.heightAnchor.constraint(equalToConstant: 38)
        actH = actField.heightAnchor.constraint(equalToConstant: 0)
        attH = attStrip.heightAnchor.constraint(equalToConstant: 0)
        cardBottom = card.bottomAnchor.constraint(equalTo: box.keyboardLayoutGuide.topAnchor, constant: -8)
        NSLayoutConstraint.activate([
            attStrip.topAnchor.constraint(equalTo: cv.topAnchor, constant: 8),
            attStrip.leadingAnchor.constraint(equalTo: cv.leadingAnchor, constant: 12),
            attStrip.trailingAnchor.constraint(equalTo: cv.trailingAnchor, constant: -12),
            attH,
            attStack.topAnchor.constraint(equalTo: attStrip.contentLayoutGuide.topAnchor, constant: 6),
            attStack.leadingAnchor.constraint(equalTo: attStrip.contentLayoutGuide.leadingAnchor),
            attStack.trailingAnchor.constraint(equalTo: attStrip.contentLayoutGuide.trailingAnchor),
            attStack.bottomAnchor.constraint(equalTo: attStrip.contentLayoutGuide.bottomAnchor),
            actField.topAnchor.constraint(equalTo: attStrip.bottomAnchor),
            actField.leadingAnchor.constraint(equalTo: cv.leadingAnchor, constant: 16),
            actField.trailingAnchor.constraint(equalTo: cv.trailingAnchor, constant: -16),
            actH,
            card.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: 12),
            card.trailingAnchor.constraint(equalTo: box.trailingAnchor, constant: -12),
            cardBottom,
            text.topAnchor.constraint(equalTo: actField.bottomAnchor),
            text.leadingAnchor.constraint(equalTo: cv.leadingAnchor, constant: 16),
            text.trailingAnchor.constraint(equalTo: cv.trailingAnchor, constant: -16),
            textH,
            recRow.leadingAnchor.constraint(equalTo: cv.leadingAnchor, constant: 6),
            recRow.trailingAnchor.constraint(equalTo: text.trailingAnchor),
            recRow.centerYAnchor.constraint(equalTo: text.centerYAnchor),
            placeholder.leadingAnchor.constraint(equalTo: text.leadingAnchor),
            placeholder.topAnchor.constraint(equalTo: text.topAnchor, constant: 8),
            row.topAnchor.constraint(equalTo: text.bottomAnchor, constant: 4),
            row.leadingAnchor.constraint(equalTo: cv.leadingAnchor, constant: 10),
            row.trailingAnchor.constraint(equalTo: cv.trailingAnchor, constant: -10),
            row.bottomAnchor.constraint(equalTo: cv.bottomAnchor, constant: -10),
        ])
        box.keyboardLayoutGuide.followsUndockedKeyboard = false
        refreshSend()
    }

    /// 动作、录音：先把打了的字交给网页，再按网页那颗（网页会换成自己的输入框接着用）
    private func handOver(_ selector: String) {
        text.resignFirstResponder()
        js("window.__ydText && __ydText(\(jsString(text.text)))")
        press(selector)
    }

    // MARK: 模型菜单（系统菜单，两组：模型、思考强度；勾着的是现在的）

    private func modelMenu() -> [UIMenuElement] {
        func items(_ key: String, _ kind: String, _ cur: String) -> [UIMenuElement] {
            (mi[key] as? [[String]] ?? []).compactMap { p in
                guard p.count == 2 else { return nil }
                return UIAction(title: p[1], state: p[0] == cur ? .on : .off) { [weak self] _ in
                    self?.js("window.__ydModelSet && __ydModelSet(\(self?.jsString(kind) ?? "''"), \(self?.jsString(p[0]) ?? "''"))")
                }
            }
        }
        let cm = mi["model"] as? String ?? "", ce = mi["effort"] as? String ?? ""
        return [UIMenu(title: "思考强度", options: .displayInline, children: items("efforts", "effort", ce)),
                UIMenu(title: "模型", options: .displayInline, children: items("models", "model", cm))]
    }

    // MARK: 打字

    func textViewDidChange(_ tv: UITextView) {
        placeholder.isHidden = !tv.text.isEmpty || recording
        let fit = tv.sizeThatFits(CGSize(width: tv.bounds.width, height: .greatestFiniteMagnitude)).height
        let h = min(max(38, fit), 160)                       // 最多长到七八行，再多就在框里滚
        tv.isScrollEnabled = fit > 160
        if abs(textH.constant - h) > 0.5 { textH.constant = h; box?.layoutIfNeeded() }
        refreshSend()
        js("window.__ydText && __ydText(\(jsString(tv.text)))")
    }

    private func refreshSend() {
        let has = !text.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || (acting && !(actField.text ?? "").trimmingCharacters(in: .whitespaces).isEmpty) || recording || attCount > 0
        let stop = busy && !has
        var c = sendBtn.configuration ?? .filled()
        c.image = UIImage(systemName: stop ? "stop.fill" : "arrow.up",
                          withConfiguration: UIImage.SymbolConfiguration(pointSize: stop ? 13 : 16, weight: .bold))
        let recBg = call.configuration?.baseBackgroundColor ?? .label, recFg = call.configuration?.baseForegroundColor ?? .systemBackground
        c.baseBackgroundColor = recording ? recBg : stop ? .systemGray5 : accentNow   // 录音时跟「说话」胶囊一个颜色：深色实心，一看就能点   // 回话时跟网页一样：浅底、深色小方块。底色要不透明（半透明时底下「说话」的波形透出来）
        c.baseForegroundColor = recording ? recFg : stop ? .label : inkNow
        sendBtn.configuration = c
        let talk = !has && !busy
        call.isUserInteractionEnabled = talk
        sendBtn.isUserInteractionEnabled = !talk
        guard talk != talkShown else { return }
        let first = talkShown == nil
        talkShown = talk
        let w = talk ? ceil(call.intrinsicContentSize.width) : 36
        if first || box == nil || card.alpha == 0 {
            morphW.constant = w; sendBtn.alpha = talk ? 0 : 1
            return
        }
        let widthCurve = talk ? UICubicTimingParameters(controlPoint1: CGPoint(x: 0.3, y: 0.95), controlPoint2: CGPoint(x: 0.45, y: 0.95))
                              : UICubicTimingParameters(controlPoint1: CGPoint(x: 0, y: 0), controlPoint2: CGPoint(x: 0.58, y: 1))
        let grow = UIViewPropertyAnimator(duration: talk ? 0.333 : 0.167, timingParameters: widthCurve)
        grow.addAnimations { self.morphW.constant = w; self.box?.layoutIfNeeded() }
        grow.startAnimation()
        UIView.animate(withDuration: talk ? 0.15 : 0.1, delay: talk ? 0.033 : 0, options: [.beginFromCurrentState, .allowUserInteraction]) {
            self.sendBtn.alpha = talk ? 0 : 1
        }
    }

    /// 网页报来的「说话」胶囊颜色（#send 空着时的 background-color|color）
    private func paintTalk(_ s: String) {
        guard s != talkColors else { return }
        let p = s.components(separatedBy: "|")
        guard p.count == 2, let bg = Self.cssColor(p[0]), let fg = Self.cssColor(p[1]) else { return }
        var al: CGFloat = 0; bg.getRed(nil, green: nil, blue: nil, alpha: &al)
        guard al > 0.5 else { return }
        talkColors = s
        var c = call.configuration
        c?.baseBackgroundColor = bg; c?.baseForegroundColor = fg
        call.configuration = c
        if talkShown == true { morphW.constant = ceil(call.intrinsicContentSize.width) }
    }

    /// 网页 getComputedStyle 给的 "#rrggbb" / "#rrggbbaa" / "rgb(…)" / "rgba(…)" → UIColor
    static func cssColor(_ s: String) -> UIColor? {
        let t = s.trimmingCharacters(in: .whitespaces)
        if t.hasPrefix("#"), t.count == 4, let v = UInt64(t.dropFirst(), radix: 16) {   // #fff
            return UIColor(red: CGFloat((v >> 8) & 0xf) / 15, green: CGFloat((v >> 4) & 0xf) / 15, blue: CGFloat(v & 0xf) / 15, alpha: 1)
        }
        if t.hasPrefix("#"), t.count == 7 || t.count == 9, let v = UInt64(t.dropFirst(), radix: 16) {
            let rgb = t.count == 9 ? v >> 8 : v, a = t.count == 9 ? CGFloat(v & 0xff) / 255 : 1
            return UIColor(red: CGFloat((rgb >> 16) & 0xff) / 255, green: CGFloat((rgb >> 8) & 0xff) / 255, blue: CGFloat(rgb & 0xff) / 255, alpha: a)
        }
        let n = t.replacingOccurrences(of: "[^0-9.,]", with: " ", options: .regularExpression)
            .split(whereSeparator: { $0 == " " || $0 == "," }).compactMap { Double($0) }
        guard t.hasPrefix("rgb"), n.count >= 3 else { return nil }
        return UIColor(red: n[0] / 255, green: n[1] / 255, blue: n[2] / 255, alpha: n.count > 3 ? n[3] : 1)
    }

    private func tapSend() {
        if recording { press("#micBtn"); return }            // 在录音：这颗是「发出去」（网页话筒再点一下就是发）
        let t = text.text ?? ""
        let hasAct = acting && !(actField.text ?? "").trimmingCharacters(in: .whitespaces).isEmpty
        if t.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !hasAct && attCount == 0 {
            if busy { press("#send") }                       // 回话中、框里没字：就是停止
            return
        }
        js("window.__ydSend && __ydSend(\(jsString(t)))")
        text.text = ""
        textViewDidChange(text)
    }

    // MARK: 网页报来的状态

    func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage) {
        if let s = message.body as? String, s.hasPrefix("lv:") { if recording, let v = Double(s.dropFirst(3)) { wave.push(CGFloat(v)) }; return }   // 录音时网页报的音量
        // 挑表情包时往输入框光标处插一段字 [表情:名字]，发出去网页再换成图
        if let s = message.body as? String, s.hasPrefix("ins:") {
            let add = String(s.dropFirst(4))
            if let r = text.selectedTextRange { text.replace(r, withText: add) } else { text.text += add }
            textViewDidChange(text)
            return
        }
        guard let s = message.body as? String, let d = s.data(using: .utf8),
              let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else { return }
        busy = o["busy"] as? Bool ?? false
        if let a = o["accent"] as? String, let col = Self.cssColor(a) { accentNow = col }
        if let a = o["ink"] as? String, let col = Self.cssColor(a) { inkNow = col }
        if let t = o["talk"] as? String, !t.isEmpty { paintTalk(t) }
        mi = o["mi"] as? [String: Any] ?? [:]
        let pill = (o["pill"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        var mc = model.configuration
        mc?.title = pill
        model.configuration = mc
        pillNow = pill
        model.isHidden = pill.isEmpty || recording
        if let ph = o["ph"] as? String, !ph.isEmpty { placeholder.text = ph }
        card.overrideUserInterfaceStyle = (o["dark"] as? Bool ?? false) ? .dark : .light
        // 网页刷新过：之前报的高度它忘了，重报；框里的字换成网页自己的草稿
        if let b = o["boot"] as? String, b != lastBoot {
            let fresh = !lastBoot.isEmpty
            lastBoot = b; lastBottom = -1
            if fresh { text.text = o["box"] as? String ?? ""; textViewDidChange(text) }
        }
        // 从网页输入框换回来（录音完了、动作写完、图发掉了）：那边的字才是准的，整个接过来
        let sp = o["special"] as? Bool ?? false
        if special && !sp, let b = o["box"] as? String { text.text = b; textViewDidChange(text) }
        special = sp
        // 网页把字退回输入框（发送失败）、打开时填回草稿：框里空着就接过来
        if !sp, let b = o["box"] as? String, !b.isEmpty, text.text.isEmpty, !text.isFirstResponder {
            text.text = b
            textViewDidChange(text)
        }
        setActing(o["acting"] as? Bool ?? false, web: o["act"] as? String ?? "")
        setRec(o["rec"] as? Bool ?? false, o["recT"] as? String ?? "")
        setAtts(o["atts"] as? [[String: Any]] ?? [])
        setStk(o["stk"] as? Bool ?? false, o["stkH"] as? Double ?? 0)
        let hide = o["hidden"] as? Bool ?? true
        if hide != hidden {
            hidden = hide
            if hide { text.resignFirstResponder() }
            UIView.animate(withDuration: hide ? 0.12 : 0.22) { self.card.alpha = hide ? 0 : 1 }
            card.isUserInteractionEnabled = !hide
        }
        refreshSend()
        layoutChanged()
    }

    /// 挂着的图、文件：一排 64 的小方块（图用网页给的预览图，文件写名字），右上角 × 叫网页拿掉那一个
    private func setAtts(_ list: [[String: Any]]) {
        let sig = list.map { ($0["k"] as? String ?? "") + ":" + String(($0["t"] as? String ?? "").count) + ":" + ($0["n"] as? String ?? "") + ":" + String(($0["u"] as? Int) ?? -2) + ":" + String(($0["e"] as? Int) ?? 0) }.joined(separator: "|")
        guard sig != attSig else { return }
        attSig = sig
        attCount = list.count
        attStack.arrangedSubviews.forEach { $0.removeFromSuperview() }
        for (i, a) in list.enumerated() {
            let cell = UIView()
            cell.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([cell.widthAnchor.constraint(equalToConstant: 64), cell.heightAnchor.constraint(equalToConstant: 64)])
            let tile = UIView()
            tile.backgroundColor = .tertiarySystemFill
            tile.layer.cornerRadius = 12; tile.layer.cornerCurve = .continuous; tile.clipsToBounds = true
            tile.translatesAutoresizingMaskIntoConstraints = false
            cell.addSubview(tile)
            NSLayoutConstraint.activate([tile.leadingAnchor.constraint(equalTo: cell.leadingAnchor), tile.trailingAnchor.constraint(equalTo: cell.trailingAnchor),
                                         tile.topAnchor.constraint(equalTo: cell.topAnchor), tile.bottomAnchor.constraint(equalTo: cell.bottomAnchor)])
            let t = a["t"] as? String ?? ""
            if let comma = t.firstIndex(of: ","), let d = Data(base64Encoded: String(t[t.index(after: comma)...])), let img = UIImage(data: d) {
                let iv = UIImageView(image: img)
                iv.contentMode = .scaleAspectFill
                iv.translatesAutoresizingMaskIntoConstraints = false
                tile.addSubview(iv)
                NSLayoutConstraint.activate([iv.leadingAnchor.constraint(equalTo: tile.leadingAnchor), iv.trailingAnchor.constraint(equalTo: tile.trailingAnchor),
                                             iv.topAnchor.constraint(equalTo: tile.topAnchor), iv.bottomAnchor.constraint(equalTo: tile.bottomAnchor)])
            } else {
                let l = UILabel()
                l.text = (a["k"] as? String) == "img" ? "图" : (a["n"] as? String ?? "文件")
                l.font = .systemFont(ofSize: 11); l.textColor = .secondaryLabel; l.numberOfLines = 3; l.textAlignment = .center
                l.translatesAutoresizingMaskIntoConstraints = false
                tile.addSubview(l)
                NSLayoutConstraint.activate([l.leadingAnchor.constraint(equalTo: tile.leadingAnchor, constant: 4), l.trailingAnchor.constraint(equalTo: tile.trailingAnchor, constant: -4),
                                             l.centerYAnchor.constraint(equalTo: tile.centerYAnchor)])
            }
            // 传图看不到进度。网页传的时候 u 是 0–99（-1 是在压缩），e=1 是没传上：叠一层暗的写百分比 / 红的写「点我重传」
            let up = (a["u"] as? Int) ?? -2, bad = ((a["e"] as? Int) ?? 0) == 1
            if bad || up >= -1 {
                let ov = UIView()
                ov.backgroundColor = bad ? UIColor(red: 0.82, green: 0.27, blue: 0.23, alpha: 0.75) : UIColor.black.withAlphaComponent(0.4)
                ov.translatesAutoresizingMaskIntoConstraints = false
                tile.addSubview(ov)
                NSLayoutConstraint.activate([ov.leadingAnchor.constraint(equalTo: tile.leadingAnchor), ov.trailingAnchor.constraint(equalTo: tile.trailingAnchor),
                                             ov.topAnchor.constraint(equalTo: tile.topAnchor), ov.bottomAnchor.constraint(equalTo: tile.bottomAnchor)])
                if !bad && up == -1 {
                    let sp = UIActivityIndicatorView(style: .medium)
                    sp.color = .white; sp.startAnimating(); sp.translatesAutoresizingMaskIntoConstraints = false
                    ov.addSubview(sp)
                    NSLayoutConstraint.activate([sp.centerXAnchor.constraint(equalTo: ov.centerXAnchor), sp.centerYAnchor.constraint(equalTo: ov.centerYAnchor)])
                } else {
                    let l = UILabel()
                    l.text = bad ? "没传上\n点我重传" : "\(up)%"
                    l.font = .systemFont(ofSize: bad ? 10.5 : 12, weight: .semibold); l.textColor = .white; l.numberOfLines = 2; l.textAlignment = .center
                    l.translatesAutoresizingMaskIntoConstraints = false
                    ov.addSubview(l)
                    NSLayoutConstraint.activate([l.centerXAnchor.constraint(equalTo: ov.centerXAnchor), l.centerYAnchor.constraint(equalTo: ov.centerYAnchor)])
                }
                if bad {
                    let tap = UIButton(type: .custom)
                    tap.translatesAutoresizingMaskIntoConstraints = false
                    tap.addAction(UIAction { [weak self] _ in self?.js("try { attRetry(\(i)); } catch (e) {}") }, for: .touchUpInside)
                    ov.addSubview(tap)
                    NSLayoutConstraint.activate([tap.leadingAnchor.constraint(equalTo: ov.leadingAnchor), tap.trailingAnchor.constraint(equalTo: ov.trailingAnchor),
                                                 tap.topAnchor.constraint(equalTo: ov.topAnchor), tap.bottomAnchor.constraint(equalTo: ov.bottomAnchor)])
                }
            }
            let x = UIButton(type: .system)
            var xc = UIButton.Configuration.plain()
            xc.image = UIImage(systemName: "xmark.circle.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 18, weight: .semibold))
            xc.baseForegroundColor = .white
            xc.contentInsets = .zero
            x.configuration = xc
            x.layer.shadowColor = UIColor.black.cgColor; x.layer.shadowOpacity = 0.35; x.layer.shadowRadius = 2; x.layer.shadowOffset = .zero
            x.translatesAutoresizingMaskIntoConstraints = false
            x.addAction(UIAction { [weak self] _ in self?.js("try { atts.splice(\(i), 1); attDraw(); } catch (e) {}") }, for: .touchUpInside)
            cell.addSubview(x)
            NSLayoutConstraint.activate([x.topAnchor.constraint(equalTo: cell.topAnchor, constant: 2), x.trailingAnchor.constraint(equalTo: cell.trailingAnchor, constant: -2),
                                         x.widthAnchor.constraint(equalToConstant: 24), x.heightAnchor.constraint(equalToConstant: 24)])
            attStack.addArrangedSubview(cell)
        }
        UIView.animate(withDuration: 0.2) {
            self.attH.constant = list.isEmpty ? 0 : 76
            self.box?.layoutIfNeeded()
        } completion: { _ in self.layoutChanged() }
    }

    /// 录音：网页在录（body.rec）就把打字那行换成「取消 · ● 计时」
    private func setRec(_ on: Bool, _ t: String) {
        recLabel.text = "● " + (t.isEmpty ? "0:00" : t)
        guard on != recording else { return }
        recording = on
        if on { text.resignFirstResponder(); actField.resignFirstResponder() }
        recRow.isHidden = !on
        if on { wave.reset() }
        wave.running = on
        [plus, act, mic].forEach { $0.isHidden = on }               // 录音时底下只留发送键
        model.isHidden = on || pillNow.isEmpty
        text.alpha = on ? 0 : 1; text.isUserInteractionEnabled = !on
        actField.alpha = on || !acting ? 0 : 1
        placeholder.isHidden = on || !text.text.isEmpty
    }

    /// 表情面板：网页说开了，就收键盘、把输入栏挪到面板上面（面板占着原来键盘的位置）；关了回到贴着键盘
    private func setStk(_ on: Bool, _ h: Double) {
        guard on != stkOn || (on && abs(h - stkH) > 1) else { return }
        stkOn = on; stkH = h
        if on { text.resignFirstResponder(); actField.resignFirstResponder() }
        let safe = Double(box?.safeAreaInsets.bottom ?? 0)
        UIView.animate(withDuration: 0.25) {
            self.cardBottom.constant = on ? -CGFloat(8 + max(0, h - safe)) : -8
            self.box?.layoutIfNeeded()
        } completion: { _ in self.layoutChanged(stick: true) }
    }

    /// 点输入框要打字：表情面板开着就叫网页收起来（键盘回到那个位置）
    func textViewDidBeginEditing(_ tv: UITextView) {
        if stkOn { js("typeof stkOpen === 'function' && stkOpen(false)") }
    }

    /// 动作开关：网页说了算（actSet），这边跟着出、收那一行；刚打开就把光标放进去，收起时清掉
    private func setActing(_ on: Bool, web: String) {
        var c = act.configuration
        c?.baseBackgroundColor = on ? accentNow : .tertiarySystemFill
        c?.baseForegroundColor = on ? inkNow : .label
        act.configuration = c
        guard on != acting else { return }
        acting = on
        if on { actField.text = web } else { actField.text = ""; if actField.isFirstResponder { text.becomeFirstResponder() } }
        UIView.animate(withDuration: 0.2) {
            self.actH.constant = on ? 30 : 0
            self.actField.alpha = on ? 1 : 0
            self.box?.layoutIfNeeded()
        } completion: { _ in self.layoutChanged() }
        if on && !hidden { actField.becomeFirstResponder() }
    }

    /// 输入框挪了、长高了：告诉网页底下要垫多高（压缩那行、引用条、Clawd 都站在它上面）
    func layoutChanged(stick: Bool = false) {
        guard let wv = webView, !hidden else { return }
        let bottom = Double(wv.frame.maxY - card.frame.minY)
        if abs(bottom - lastBottom) < 1 && !stick { return }
        lastBottom = bottom
        js("window.__ydBottom && __ydBottom(\(Int(bottom)), \(stick))")
    }

    // MARK: 小工具

    private func press(_ selector: String) {
        js("(() => { const e = document.querySelector('\(selector)'); if (e) e.click(); })()")
    }

    private func js(_ code: String) {
        webView?.evaluateJavaScript(code, completionHandler: nil)
    }

    fileprivate func jsString(_ s: String) -> String {
        let d = (try? JSONSerialization.data(withJSONObject: [s])) ?? Data("[\"\"]".utf8)
        let a = String(decoding: d, as: UTF8.self)
        return String(a.dropFirst().dropLast())
    }
}

/// 录音那一排跳的竖条（录音界面再优化）：网页每 80 毫秒报一次音量，新的从右边进、往左走
/// 声波卡、不顺。以前每报一次整排往左跳一格（一秒 12 下）。现在跟着屏幕刷新（CADisplayLink）连续往左滑：
/// 两次音量之间按过了多久挪一部分格子，最新那根从右边慢慢长出来
@available(iOS 26.0, *)
final class RecWaveClassic: UIView {
    private var levels: [CGFloat] = []
    private var lastPush = CACurrentMediaTime()
    private var link: CADisplayLink?
    private let period: CFTimeInterval = 0.08
    /// 只在录音时一帧帧重画；不录音时停着，不白费电
    var running = false { didSet { link?.isPaused = !running } }
    override init(frame: CGRect) { super.init(frame: frame); isOpaque = false; contentMode = .redraw }
    required init?(coder: NSCoder) { fatalError() }
    func reset() { levels = []; lastPush = CACurrentMediaTime(); setNeedsDisplay() }
    func push(_ v: CGFloat) {
        levels.append(min(1, max(0, v))); if levels.count > 120 { levels.removeFirst(levels.count - 120) }
        lastPush = CACurrentMediaTime()
    }
    override func didMoveToWindow() {
        super.didMoveToWindow()
        link?.invalidate(); link = nil
        guard window != nil else { return }
        let l = CADisplayLink(target: self, selector: #selector(tick))
        l.isPaused = !running
        l.add(to: .main, forMode: .common); link = l
    }
    @objc private func tick() { if !isHidden && alpha > 0.01 && window != nil { setNeedsDisplay() } }
    override func draw(_ rect: CGRect) {
        let step: CGFloat = 5, w: CGFloat = 3, n = Int(bounds.width / step) + 1
        let frac = CGFloat(min(1, max(0, (CACurrentMediaTime() - lastPush) / period)))
        UIColor.secondaryLabel.setFill()
        for i in 0..<n {
            let k = levels.count - n + i
            var lv: CGFloat = k >= 0 ? levels[k] : 0
            if k == levels.count - 1 { lv *= frac }                       // 最新那根慢慢长出来
            let h = max(3, lv * bounds.height)
            let x = CGFloat(i) * step + step * (1 - frac) - step           // 整排连续往左滑
            if x < -w || x > bounds.width { continue }
            let r = CGRect(x: x, y: (bounds.height - h) / 2, width: w, height: h)
            UIBezierPath(roundedRect: r, cornerRadius: w / 2).fill()
        }
    }
}
