import SwiftUI
import UserNotifications

@main
struct MarkhamAutoBookApp: App {
    @StateObject private var store = AppStore()

    init() {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
    }

    var body: some Scene {
        WindowGroup {
            ContentView()
                .environmentObject(store)
        }
    }
}
