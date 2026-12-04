import SwiftUI
import UIKit

@MainActor
final class PasoFiReceiptPrintPresenter {
    private var ticket: String?

    func receive(_ url: URL, from root: UIViewController?) -> Bool {
        guard PasoFiReceiptLink.matches(url) else { return false }
        guard let value = PasoFiReceiptLink.ticket(url) else { return true }
        if let presented = root?.presentedViewController, presented is UIHostingController<PasoFiReceiptPrintSheet> {
            return true
        }
        ticket = value
        presentIfActive(from: root)
        return true
    }

    func presentIfActive(from root: UIViewController?) {
        guard let root, root.viewIfLoaded?.window?.windowScene?.activationState == .foregroundActive,
              root.presentedViewController == nil, let ticket else { return }
        self.ticket = nil
        let model = PasoFiReceiptPrintModel(ticket: ticket)
        let sheet = UIHostingController(rootView: PasoFiReceiptPrintSheet(model: model))
        sheet.modalPresentationStyle = .formSheet
        root.present(sheet, animated: true)
    }
}

@MainActor
final class PasoFiReceiptPrintModel: ObservableObject {
    struct Device: Identifiable {
        let id: UUID
        let name: String
    }

    @Published private(set) var devices: [Device] = []
    @Published var selected: UUID?
    @Published var printerModel = ""
    @Published private(set) var scanning = false
    @Published private(set) var printing = false
    @Published private(set) var completed = false
    @Published private(set) var message = ""
    let available = PasoFiNetumPrinterTransport.isSDKAvailable()

    private let ticket: String
    private let transport = PasoFiNetumPrinterTransport.sharedTransport()
    private let client = PasoFiReceiptPrintClient()
    private var scanDeadline: Task<Void, Never>?
    private var connectionDeadline: Task<Void, Never>?
    private var printTask: Task<Void, Never>?

    init(ticket: String) {
        self.ticket = ticket
    }

    func scan() {
        guard available, !printing, !completed else { return }
        stopScan()
        selected = nil
        devices = []
        message = ""
        scanning = true
        do {
            try transport.scan(withUserConsent: true, onDiscovery: { [weak self] identifier, name in
                guard let self, self.scanning, !self.devices.contains(where: { $0.id == identifier }) else { return }
                let displayName = name.isEmpty ? "Bluetooth printer" : String(name.prefix(64))
                self.devices.append(Device(id: identifier, name: displayName))
            })
        } catch {
            stopScan()
            message = "Turn on Bluetooth and allow PasoFi to find your printer."
            return
        }
        scanDeadline = Task {
            try? await Task.sleep(nanoseconds: 7_000_000_000)
            guard !Task.isCancelled else { return }
            stopScan()
            if devices.isEmpty { message = "Turn on the printer, keep it near this device and scan again." }
        }
    }

    func stopScan() {
        scanDeadline?.cancel()
        scanDeadline = nil
        if scanning { transport.stopScan() }
        scanning = false
    }

    func printReceipt() {
        guard let selected, ["NT-1809", "NT-1809DD"].contains(printerModel),
              !printing, !completed, available else { return }
        stopScan()
        printing = true
        message = "Connecting to your printer…"
        transport.stateDidChange = { [weak self] state in
            guard let self, self.printing else { return }
            if state == .connected {
                self.connectionDeadline?.cancel()
                self.printTask = Task { await self.submit() }
            } else if state == .idle && self.printTask == nil {
                self.connectionFailed()
            }
        }
        do {
            try transport.connectSelectedPrinter(selected, confirmedModel: printerModel, userConsent: true)
        } catch {
            connectionFailed()
            return
        }
        if printTask == nil {
            connectionDeadline = Task {
                try? await Task.sleep(nanoseconds: 12_000_000_000)
                guard !Task.isCancelled else { return }
                connectionFailed()
            }
        }
    }

    func close() {
        stopScan()
        connectionDeadline?.cancel()
        printTask?.cancel()
        transport.stateDidChange = nil
        if available { transport.disconnect() }
        client.close()
    }

    private func connectionFailed() {
        connectionDeadline?.cancel()
        transport.stateDidChange = nil
        transport.disconnect()
        printing = false
        selected = nil
        message = "Could not connect. Check the printer, then scan and try again."
    }

    private func submit() async {
        var claimMade = false
        var submitted = false
        do {
            let claim = try await client.claim(ticket)
            claimMade = true
            let image = try claim.printableImage()
            guard !Task.isCancelled, transport.state == .connected else {
                throw PasoFiReceiptPrintError.requestFailed
            }
            try transport.submitReceiptImage(image, userConsent: true)
            submitted = true
        } catch {
            // A claim can finish while the connection drops. Never submit the same job again.
        }
        if claimMade {
            try? await client.record(ticket, submitted: submitted)
        }
        guard !Task.isCancelled else { return }
        message = submitted
            ? "Receipt sent. Check the paper before printing another copy."
            : "Printing could not finish. Open a new print link from the receipt."
        completed = true
        printing = false
    }
}

struct PasoFiReceiptPrintSheet: View {
    @ObservedObject var model: PasoFiReceiptPrintModel
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationView {
            Form {
                if model.available && !model.completed {
                    Section("NETUM printer") {
                        if model.scanning {
                            ProgressView("Looking for printers")
                        } else {
                            Button("Find nearby printers") { model.scan() }
                                .disabled(model.printing)
                        }
                        if !model.devices.isEmpty {
                            Picker("Printer", selection: $model.selected) {
                                Text("Choose your printer").tag(UUID?.none)
                                ForEach(model.devices) { device in
                                    Text("\(device.name) · \(device.id.uuidString.suffix(4))").tag(Optional(device.id))
                                }
                            }
                            .disabled(model.printing)
                            Picker("Model on the label", selection: $model.printerModel) {
                                Text("Choose the model").tag("")
                                Text("NT-1809").tag("NT-1809")
                                Text("NT-1809DD").tag("NT-1809DD")
                            }
                            .disabled(model.printing)
                            Button("Print receipt") { model.printReceipt() }
                                .disabled(model.selected == nil || model.printerModel.isEmpty || model.printing)
                        }
                    }
                }
                if !model.available {
                    Text("This PasoFi build needs the NETUM printing option. Return to the receipt to use the system print dialog.")
                }
                if !model.message.isEmpty {
                    Section {
                        if model.printing { ProgressView(model.message) }
                        else { Text(model.message) }
                    }
                }
            }
            .navigationTitle("Print receipt")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(model.completed ? "Done" : "Close") { dismiss() }
                }
            }
        }
        .navigationViewStyle(.stack)
        .onDisappear { model.close() }
    }
}
