import SwiftUI
import WebKit

struct WebViewContainer: UIViewRepresentable {
    let webView: WKWebView
    func makeUIView(context: Context) -> WKWebView { webView }
    func updateUIView(_ uiView: WKWebView, context: Context) {}
}

struct ContentView: View {
    @EnvironmentObject var store: AppStore
    @StateObject private var engineWrapper = EngineHolder()
    @State private var selectedTab: Int = 0
    @State private var showRecordSheet: Bool = false
    @State private var parsedInfo: DetailInfo? = nil
    @State private var alertMessage: String? = nil

    var body: some View {
        let engine = engineWrapper.getOrCreate(store: store)

        TabView(selection: $selectedTab) {
            BrowserTabView(
                engine: engine,
                selectedTab: $selectedTab,
                showRecordSheet: $showRecordSheet,
                parsedInfo: $parsedInfo,
                alertMessage: $alertMessage
            )
            .tabItem {
                Label("瀏覽器", systemImage: "safari")
            }
            .tag(0)

            PlansAndAccountsTabView(
                engine: engine,
                selectedTab: $selectedTab
            )
            .tabItem {
                Label("計劃 (\(store.plans.filter { !$0.isFinished }.count))", systemImage: "clock.badge.checkmark")
            }
            .tag(1)
        }
        .sheet(isPresented: $showRecordSheet) {
            if let info = parsedInfo {
                RecordPlanSheet(info: info) { newPlan in
                    store.addOrUpdatePlan(newPlan)
                    selectedTab = 1
                }
            }
        }
        .alert("提示", isPresented: Binding(
            get: { alertMessage != nil },
            set: { if !$0 { alertMessage = nil } }
        )) {
            Button("好", role: .cancel) {}
        } message: {
            Text(alertMessage ?? "")
        }
    }
}

@MainActor
final class EngineHolder: ObservableObject {
    private var engine: WebViewEngine?
    func getOrCreate(store: AppStore) -> WebViewEngine {
        if let e = engine { return e }
        let e = WebViewEngine(store: store)
        e.loadUrl(e.currentUrl)
        self.engine = e
        return e
    }
}

struct BrowserTabView: View {
    @EnvironmentObject var store: AppStore
    @ObservedObject var engine: WebViewEngine
    @Binding var selectedTab: Int
    @Binding var showRecordSheet: Bool
    @Binding var parsedInfo: DetailInfo?
    @Binding var alertMessage: String?

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Button {
                    if engine.webView.canGoBack { engine.webView.goBack() }
                } label: {
                    Image(systemName: "chevron.left")
                }
                .disabled(!engine.webView.canGoBack)

                Button {
                    engine.webView.reload()
                } label: {
                    Image(systemName: "arrow.clockwise")
                }

                Button("首頁") {
                    engine.loadUrl("https://cityofmarkham.perfectmind.com/23651/Clients/BookMe4?widgetId=6825ea71-e5b7-4c2a-948f-9195507ad90a")
                }
                .font(.subheadline)

                Spacer()

                HStack(spacing: 4) {
                    Circle()
                        .fill(store.loginState == "in" ? Color.green : (store.loginState == "out" ? Color.red : Color.gray))
                        .frame(width: 8, height: 8)
                    Text(store.loginState == "in" ? "已登入" : (store.loginState == "out" ? "未登入" : "狀態未知"))
                        .font(.caption)
                        .foregroundColor(.secondary)
                }

                Button("登入頁") {
                    engine.loadUrl("https://cityofmarkham.perfectmind.com/23651/MemberRegistration/MemberSignIn")
                }
                .font(.caption)
                .buttonStyle(.bordered)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(Color(.systemGroupedBackground))

            if !engine.countdownText.isEmpty {
                HStack {
                    Image(systemName: "bolt.fill")
                        .foregroundColor(.yellow)
                    Text(engine.countdownText)
                        .font(.caption.bold())
                        .lineLimit(1)
                    Spacer()
                    if store.activeRun != nil {
                        Button("停止") {
                            engine.stopCurrentRun()
                        }
                        .font(.caption.bold())
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Color.red)
                        .foregroundColor(.white)
                        .cornerRadius(6)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(Color.blue)
                .foregroundColor(.white)
            }

            WebViewContainer(webView: engine.webView)

            HStack {
                Button {
                    Task {
                        guard let info = await engine.parseCurrentDetailPage() else {
                            alertMessage = "請先進入某個活動嘅詳情頁（Class Detail）再按記錄。"
                            return
                        }
                        if info.inPersonOnly == true {
                            alertMessage = "此活動只限親身到場館報名，無法網上自動預約。"
                            return
                        }
                        if info.classId == nil || info.occurrenceDate == nil {
                            alertMessage = "無法讀取此頁面嘅活動編號或日期，請確認你已打開具體場次詳情頁。"
                            return
                        }
                        parsedInfo = info
                        showRecordSheet = true
                    }
                } label: {
                    Label("記錄此活動自動搶位", systemImage: "plus.circle.fill")
                        .font(.headline)
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
            }
            .padding(10)
            .background(Color(.systemGroupedBackground))
        }
    }
}

struct RecordPlanSheet: View {
    let info: DetailInfo
    let onSave: (Plan) -> Void
    @Environment(\.dismiss) var dismiss
    @State private var selectedDate: Date = Date()

    var body: some View {
        NavigationView {
            Form {
                Section("活動資料") {
                    Text(info.activityName ?? "未知活動")
                        .font(.headline)
                    if let occ = info.occurrenceDate {
                        Text("場次日期：\(occ)")
                    }
                    if let spots = info.spotsLeft {
                        Text("目前名額：\(spots) spots left")
                    }
                    if info.isFull == true {
                        Text("⚠️ 目前已滿（到點執行會自動進入 2 小時等位模式）")
                            .foregroundColor(.orange)
                            .font(.footnote)
                    }
                }

                Section("開放報名時間（開閘時間）") {
                    if let r = info.regResidentsRaw, !r.isEmpty {
                        Text("居民 (Residents)：\(r)").font(.caption)
                    }
                    if let m = info.regMembersRaw, !m.isEmpty {
                        Text("會員 (Members)：\(m)").font(.caption)
                    }
                    if let p = info.regPublicRaw, !p.isEmpty {
                        Text("公眾 (Public)：\(p)").font(.caption)
                    }
                    DatePicker("自動執行時間", selection: $selectedDate)
                }
            }
            .navigationTitle("新增搶位計劃")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("儲存計劃") {
                        let runMs = Int64(selectedDate.timeIntervalSince1970 * 1000)
                        let plan = Plan(
                            activityName: info.activityName ?? "Markham 活動",
                            classId: info.classId,
                            occurrenceDate: info.occurrenceDate,
                            widgetId: info.widgetId,
                            locationId: info.locationId,
                            detailUrl: info.detailUrl ?? "",
                            runAtMs: runMs
                        )
                        onSave(plan)
                        dismiss()
                    }
                }
            }
            .onAppear {
                let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
                let defaultMs = info.defaultRunAtMs(nowMs: nowMs)
                selectedDate = Date(timeIntervalSince1970: Double(defaultMs) / 1000.0)
            }
        }
    }
}

struct PlansAndAccountsTabView: View {
    @EnvironmentObject var store: AppStore
    @ObservedObject var engine: WebViewEngine
    @Binding var selectedTab: Int

    @State private var newEmail: String = ""
    @State private var newPassword: String = ""

    var body: some View {
        NavigationView {
            List {
                Section("iPhone 搶位防休眠設定") {
                    Toggle("保持螢幕常亮（搶位期間防鎖屏）", isOn: $store.keepScreenAwake)
                    Text("提示：iOS 唔允許 App 喺鎖屏或背景自動開網頁搶位。開閘前 6 分鐘會收到通知，請打開 App 保持喺此畫面或瀏覽器畫面。")
                        .font(.caption)
                        .foregroundColor(.secondary)
                }

                Section("預約計劃 (\(store.plans.count))") {
                    if store.plans.isEmpty {
                        Text("暫時未有計劃，請喺「瀏覽器」打開活動詳情頁按「記錄此活動」。")
                            .foregroundColor(.secondary)
                    } else {
                        ForEach(store.plans) { plan in
                            VStack(alignment: .leading, spacing: 6) {
                                HStack {
                                    Text(plan.activityName)
                                        .font(.headline)
                                    Spacer()
                                    Text(plan.status)
                                        .font(.caption.bold())
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(Color.blue.opacity(0.15))
                                        .cornerRadius(4)
                                }

                                Text("開閘時間：\(formatMs(plan.runAtMs))")
                                    .font(.subheadline)
                                if !plan.note.isEmpty {
                                    Text(plan.note)
                                        .font(.caption)
                                        .foregroundColor(.secondary)
                                }

                                HStack(spacing: 10) {
                                    Button("立即執行") {
                                        selectedTab = 0
                                        engine.startPlanExecution(plan: plan, mode: "run")
                                    }
                                    .buttonStyle(.borderedProminent)
                                    .controlSize(.small)

                                    Button("檢查") {
                                        selectedTab = 0
                                        engine.startPlanExecution(plan: plan, mode: "check")
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)

                                    Button(plan.paused ? "恢復" : "暫停") {
                                        var updated = plan
                                        updated.paused.toggle()
                                        updated.status = updated.paused ? "已暫停" : "未開始"
                                        store.addOrUpdatePlan(updated)
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                                }
                            }
                            .padding(.vertical, 4)
                        }
                        .onDelete { indexSet in
                            for idx in indexSet {
                                store.deletePlan(id: store.plans[idx].id)
                            }
                        }
                    }
                }

                Section("已儲存帳戶（Keychain 加密）") {
                    ForEach(store.savedUsers) { user in
                        HStack {
                            Image(systemName: "person.crop.circle.fill")
                            Text(user.email)
                            Spacer()
                            Button(role: .destructive) {
                                store.deleteSavedUser(email: user.email)
                            } label: {
                                Image(systemName: "trash")
                            }
                        }
                    }

                    VStack(spacing: 8) {
                        TextField("PerfectMind Email", text: $newEmail)
                            .keyboardType(.emailAddress)
                            .autocapitalization(.none)
                        SecureField("密碼", text: $newPassword)
                        Button("新增帳戶（加密保存）") {
                            store.addSavedUser(email: newEmail, password: newPassword)
                            newEmail = ""
                            newPassword = ""
                        }
                        .disabled(newEmail.isEmpty || newPassword.isEmpty)
                    }
                }
            }
            .navigationTitle("Markham AutoBook")
        }
    }

    private func formatMs(_ ms: Int64) -> String {
        let d = Date(timeIntervalSince1970: Double(ms) / 1000.0)
        let f = DateFormatter()
        f.dateFormat = "yyyy-MM-dd HH:mm:ss"
        return f.string(from: d)
    }
}
