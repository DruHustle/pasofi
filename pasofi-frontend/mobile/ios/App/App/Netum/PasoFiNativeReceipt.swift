import CoreImage
import Foundation
import UIKit

enum PasoFiReceiptPrintError: Error {
    case requestFailed
    case invalidReceipt
}

enum PasoFiReceiptLink {
    static let host = "hotspot.pasofi.mobile.onesa.eu"
    static let path = "/native/receipt-print.html"

    static func matches(_ url: URL) -> Bool {
        url.scheme == "https" && url.host == host && url.path == path
    }

    static func ticket(_ url: URL) -> String? {
        guard matches(url), let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.user == nil, parts.password == nil, parts.port == nil,
              parts.percentEncodedPath == path, parts.percentEncodedQuery == nil,
              let fragment = parts.percentEncodedFragment,
              fragment.range(of: "^ticket=[A-Za-z0-9_-]{43}$", options: .regularExpression) != nil else {
            return nil
        }
        return String(fragment.dropFirst("ticket=".count))
    }
}

final class PasoFiReceiptPrintClient: NSObject, URLSessionTaskDelegate {
    private let origin = "https://pasofi.mobile.onesa.eu"
    private lazy var session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 8
        configuration.timeoutIntervalForResource = 10
        configuration.waitsForConnectivity = false
        return URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
    }()

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func claim(_ ticket: String) async throws -> PasoFiReceiptClaim {
        let data = try await request("claim", body: ["ticket": ticket])
        return try JSONDecoder().decode(PasoFiReceiptClaim.self, from: data)
    }

    func record(_ ticket: String, submitted: Bool) async throws {
        _ = try await request("result", body: [
            "ticket": ticket,
            "status": submitted ? "unknown" : "failed",
            "errorCode": submitted ? "submission_unverified" : "platform_unavailable",
        ])
    }

    func close() {
        session.invalidateAndCancel()
    }

    private func request(_ action: String, body: [String: String]) async throws -> Data {
        guard let url = URL(string: origin + "/api/native/receipt-print/" + action) else {
            throw PasoFiReceiptPrintError.requestFailed
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (bytes, response) = try await session.bytes(for: request)
        guard let http = response as? HTTPURLResponse, http.url == url,
              http.statusCode == 200 || (action == "result" && http.statusCode == 204),
              http.mimeType == "application/json" || http.statusCode == 204,
              http.expectedContentLength <= 16_384 else {
            throw PasoFiReceiptPrintError.requestFailed
        }
        var data = Data()
        for try await byte in bytes {
            guard data.count < 16_384 else { throw PasoFiReceiptPrintError.requestFailed }
            data.append(byte)
        }
        return data
    }
}

struct PasoFiReceiptClaim: Decodable {
    struct Job: Decodable {
        let saleId: UUID?
        let siteId: UUID
        let voucherId: UUID?
        let kind: String
        let transport: String
        let status: String
        let paperWidth: Int
        let copies: Int
        let reprint: Bool
    }

    struct Receipt: Decodable {
        struct Sale: Decodable {
            struct Payment: Decodable {
                let method: String
                let evidence: String
                let receivedMinor: Int
                let currency: String
                let confirmedAt: String
            }

            let id: UUID
            let siteId: UUID
            let siteName: String
            let bundleId: String
            let priceMinor: Int
            let currency: String
            let startBy: String
            let soldAt: String
            let validitySeconds: Int
            let delivery: String
            let simulation: Bool
            /// Only a service with several phones per bundle sends the number.
            let phones: Int?
            let payment: Payment
        }

        struct Voucher: Decodable {
            let id: UUID
            let code: String
            let state: String
        }

        let sale: Sale
        let voucher: Voucher
    }

    let job: Job
    let receipt: Receipt?

    @MainActor
    func printableImage() throws -> UIImage {
        guard job.transport == "system", job.status == "printing",
              job.paperWidth == 58, (1...5).contains(job.copies) else {
            throw PasoFiReceiptPrintError.invalidReceipt
        }
        if job.kind == "test", receipt == nil, job.saleId == nil, job.voucherId == nil {
            return raster(rows: ["PasoFi", "Test receipt", "58 mm paper"], voucher: nil, height: 126)
        }
        guard job.kind == "receipt", let receipt,
              receipt.sale.id == job.saleId, receipt.sale.siteId == job.siteId, receipt.voucher.id == job.voucherId,
              receipt.voucher.state == "valid", receipt.sale.delivery == "paper",
              receipt.sale.payment.method == "cash", receipt.sale.payment.evidence == "agent_attestation",
              receipt.sale.payment.receivedMinor == receipt.sale.priceMinor,
              receipt.sale.payment.currency == receipt.sale.currency,
              !receipt.sale.payment.confirmedAt.isEmpty, receipt.sale.priceMinor > 0,
              receipt.sale.validitySeconds > 0,
              receipt.sale.currency.range(of: "^[A-Z]{3}$", options: .regularExpression) != nil else {
            throw PasoFiReceiptPrintError.invalidReceipt
        }
        let code = receipt.voucher.code.uppercased().filter { !$0.isWhitespace && $0 != "-" }
        guard code.range(of: "^[A-HJ-NP-Z2-9]{16}$", options: .regularExpression) != nil,
              let qr = renderQR("https://hotspot.pasofi.mobile.onesa.eu/connect#voucher?code=" + code) else {
            throw PasoFiReceiptPrintError.invalidReceipt
        }
        let amount = (Double(receipt.sale.priceMinor) / 100).formatted(.currency(code: receipt.sale.currency))
        let phones = receipt.sale.phones.flatMap { (2...5).contains($0) ? $0 : nil }
        var rows = [
            "PasoFi",
            bounded(receipt.sale.siteName),
            bounded(receipt.sale.bundleId) + " · " + duration(receipt.sale.validitySeconds)
                + (phones.map { " · \($0) phones at once" } ?? ""),
            // The line for several phones takes the room of the demo mark, so five copies still fit one raster.
            "Cash paid " + amount + (phones != nil && receipt.sale.simulation ? " · Demo receipt" : ""),
            "Sale " + receipt.sale.id.uuidString.lowercased(),
            "Sold " + dateLabel(receipt.sale.soldAt),
            "Start by " + dateLabel(receipt.sale.startBy),
        ]
        if receipt.sale.simulation && phones == nil { rows.append("Demo receipt") }
        return raster(rows: rows, voucher: (code, qr), height: 480, severalPhones: phones != nil)
    }

    private func bounded(_ value: String) -> String {
        value.unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) }
            .prefix(100).map { String($0) }.joined()
    }

    private func dateLabel(_ value: String) -> String {
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let date = fractional.date(from: value) ?? ISO8601DateFormatter().date(from: value)
        return date?.formatted(date: .abbreviated, time: .shortened) ?? bounded(value)
    }

    private func duration(_ seconds: Int) -> String {
        if seconds % 86_400 == 0 { return "\(seconds / 86_400) d" }
        if seconds % 3_600 == 0 { return "\(seconds / 3_600) h" }
        return "\(max(1, seconds / 60)) min"
    }

    private func renderQR(_ value: String) -> UIImage? {
        let filter = CIFilter(name: "CIQRCodeGenerator")
        filter?.setValue(Data(value.utf8), forKey: "inputMessage")
        filter?.setValue("M", forKey: "inputCorrectionLevel")
        guard let image = filter?.outputImage,
              let bitmap = CIContext().createCGImage(image, from: image.extent) else { return nil }
        return UIImage(cgImage: bitmap)
    }

    @MainActor
    private func raster(rows: [String], voucher: (String, UIImage)?, height: CGFloat,
                        severalPhones: Bool = false) -> UIImage {
        let width: CGFloat = 384
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        return UIGraphicsImageRenderer(size: CGSize(width: width, height: height * CGFloat(job.copies)),
                                       format: format).image { context in
            UIColor.white.setFill()
            context.fill(CGRect(x: 0, y: 0, width: width, height: height * CGFloat(job.copies)))
            context.cgContext.interpolationQuality = .none
            let paragraph = NSMutableParagraphStyle()
            paragraph.alignment = .center
            paragraph.lineBreakMode = .byTruncatingMiddle
            for copy in 0..<job.copies {
                var y = CGFloat(copy) * height + 12
                func draw(_ text: String, font: UIFont, lineHeight: CGFloat = 20) {
                    NSString(string: text).draw(in: CGRect(x: 12, y: y, width: width - 24, height: lineHeight),
                                                  withAttributes: [.font: font, .foregroundColor: UIColor.black,
                                                                   .paragraphStyle: paragraph])
                    y += lineHeight
                }
                for (index, row) in rows.enumerated() {
                    draw(row, font: index == 0 ? .boldSystemFont(ofSize: 24) : .systemFont(ofSize: 16),
                         lineHeight: index == 0 ? 29 : 20)
                }
                if job.reprint || copy > 0 { draw("Duplicate copy", font: .boldSystemFont(ofSize: 16)) }
                if let (code, qr) = voucher {
                    let groups = stride(from: 0, to: code.count, by: 4).map { String(code.dropFirst($0).prefix(4)) }
                    draw(groups.joined(separator: " "), font: .monospacedSystemFont(ofSize: 24, weight: .bold),
                         lineHeight: 28)
                    let modules = qr.size.width
                    let scale = floor(232 / (modules + 8))
                    let side = modules * scale
                    y += 4 * scale
                    qr.draw(in: CGRect(x: (width - side) / 2, y: y, width: side, height: side))
                    y += side + 4 * scale
                    draw("Scan on PasoFi Wi-Fi to redeem", font: .systemFont(ofSize: 15), lineHeight: 18)
                    if severalPhones {
                        draw("Enter the same code on each phone.", font: .systemFont(ofSize: 15), lineHeight: 18)
                    }
                }
            }
        }
    }
}
