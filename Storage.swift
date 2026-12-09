import Foundation
import Security
import UserNotifications

enum KeychainHelper {
    private static let service = "com.sai.markhamautobook.users"

    static func saveUsers(_ users: [SavedUser]) {
        guard let data = try? JSONEncoder().encode(users) else { return }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: "saved_users_list"
        ]
        SecItemDelete(query as CFDictionary)
        var newItem = query
        newItem[kSecValueData as String] = data
        SecItemAdd(newItem as CFDictionary, nil)
    }

    static func loadUsers() -> [SavedUser] {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: "saved_users_list",
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data,
              let users = try? JSONDecoder().decode([SavedUser].self, from: data) else {
            return []
        }
        return users
    }
}

@MainActor
final class AppStore: ObservableObject {
    @Published var plans: [Plan] = []
    @Published var activeRun: ActiveRun? = nil
    @Published var savedUsers: [SavedUser] = []
    @Published var loginState: String = "unknown"
    @Published var keepScreenAwake: Bool = true {
        didSet {
            UIApplication.shared.isIdleTimerDisabled = keepScreenAwake
        }
    }

    private let plansKey = "mab_plans_v1"
    private let activeRunKey = "mab_active_run_v1"
    private let loginStateKey = "mab_login_state_v1"

    init() {
        loadAll()
        UIApplication.shared.isIdleTimerDisabled = keepScreenAwake
    }

    func loadAll() {
        if let data = UserDefaults.standard.data(forKey: plansKey),
           let decoded = try? JSONDecoder().decode([Plan].self, from: data) {
            plans = decoded.sorted { $0.runAtMs < $1.runAtMs }
        }
        if let data = UserDefaults.standard.data(forKey: activeRunKey),
           let decoded = try? JSONDecoder().decode(ActiveRun.self, from: data) {
            activeRun = decoded
        }
        savedUsers = KeychainHelper.loadUsers()
        loginState = UserDefaults.standard.string(forKey: loginStateKey) ?? "unknown"
    }

    func savePlans() {
        plans.sort { $0.runAtMs < $1.runAtMs }
        if let data = try? JSONEncoder().encode(plans) {
            UserDefaults.standard.set(data, forKey: plansKey)
        }
        scheduleLocalReminders()
    }

    func addOrUpdatePlan(_ plan: Plan) {
        if let idx = plans.firstIndex(where: { $0.id == plan.id }) {
            plans[idx] = plan
        } else {
            plans.append(plan)
        }
        savePlans()
    }

    func patchPlan(id: String, patch: [String: Any]) {
        guard let idx = plans.firstIndex(where: { $0.id == id }) else { return }
        if let status = patch["status"] as? String {
            plans[idx].status = status
        }
        if let note = patch["note"] as? String {
            plans[idx].note = note
        }
        if let loc = patch["locationId"] as? String {
            plans[idx].locationId = loc
        }
        savePlans()
    }

    func deletePlan(id: String) {
        plans.removeAll { $0.id == id }
        if activeRun?.plan.id == id {
            clearActiveRun()
        }
        savePlans()
    }

    func setActiveRun(_ run: ActiveRun?) {
        activeRun = run
        if let run = run, let data = try? JSONEncoder().encode(run) {
            UserDefaults.standard.set(data, forKey: activeRunKey)
        } else {
            UserDefaults.standard.removeObject(forKey: activeRunKey)
        }
    }

    func clearActiveRun() {
        setActiveRun(nil)
    }

    func addSavedUser(email: String, password: String) {
        let cleanEmail = email.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanEmail.isEmpty, !password.isEmpty else { return }
        savedUsers.removeAll { $0.email.caseInsensitiveCompare(cleanEmail) == .orderedSame }
        savedUsers.append(SavedUser(email: cleanEmail, password: password))
        KeychainHelper.saveUsers(savedUsers)
    }

    func deleteSavedUser(email: String) {
        savedUsers.removeAll { $0.email == email }
        KeychainHelper.saveUsers(savedUsers)
    }

    func mergeLoginState(newState: String, conclusive: Bool) {
        if newState == "unknown" { return }
        if newState == "in" {
            loginState = "in"
        } else if newState == "out" {
            if conclusive || loginState != "in" {
                loginState = "out"
            }
        }
        UserDefaults.standard.set(loginState, forKey: loginStateKey)
    }

    func sendNotification(title: String, body: String) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .defaultCritical
        let req = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req)
    }

    func scheduleLocalReminders() {
        let center = UNUserNotificationCenter.current()
        center.removeAllPendingNotificationRequests()
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)

        for plan in plans where !plan.paused && !plan.isFinished {
            let prepMs = plan.runAtMs - 6 * 60 * 1000
            if prepMs > nowMs {
                let content = UNMutableNotificationContent()
                content.title = "準備搶位提醒（還有 6 分鐘）"
                content.body = "「\(plan.activityName)」快將開閘，請打開 Markham AutoBook 保持前景運行！"
                content.sound = .defaultCritical
                let date = Date(timeIntervalSince1970: Double(prepMs) / 1000.0)
                let comps = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute, .second], from: date)
                let trigger = UNCalendarNotificationTrigger(dateMatching: comps, repeats: false)
                center.add(UNNotificationRequest(identifier: "prep_\(plan.id)", content: content, trigger: trigger))
            }
        }
    }
}
