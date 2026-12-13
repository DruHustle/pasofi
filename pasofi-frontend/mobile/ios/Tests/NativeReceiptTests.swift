import CoreImage
import UIKit
import XCTest

/// Exercise the production renderer in the simulator. No receipt client or printer is instantiated.
final class NativeReceiptTests: XCTestCase {
    private typealias Claim = PasoFiReceiptClaim
    private let site = UUID()
    private let sale = UUID()
    private let voucher = UUID()
    private let expectedQR = "https://hotspot.pasofi.mobile.onesa.eu/connect#voucher?code=ABCDEFGHJKLMNPQR"

    private func fixture(test: Bool = false, copies: Int = 1, reprint: Bool = false,
                         status: String = "printing", width: Int = 58, received: Int = 100,
                         evidence: String = "agent_attestation", confirmed: String = "2026-01-01T10:00:00Z",
                         state: String = "valid", code: String = "abcd-efgh-jklm-npqr",
                         mismatchedSite: Bool = false) -> Claim {
        let job = Claim.Job(saleId: test ? nil : sale, siteId: site, voucherId: test ? nil : voucher,
                            kind: test ? "test" : "receipt", transport: "system", status: status,
                            paperWidth: width, copies: copies, reprint: reprint)
        if test { return Claim(job: job, receipt: nil) }
        let payment = Claim.Receipt.Sale.Payment(method: "cash", evidence: evidence, receivedMinor: received,
                                                 currency: "USD", confirmedAt: confirmed)
        let record = Claim.Receipt.Sale(
            id: sale, siteId: mismatchedSite ? UUID() : site, siteName: "QA outlet", bundleId: "test",
            priceMinor: 100, currency: "USD", startBy: "2026-01-02T10:00:00Z", soldAt: "2026-01-01T10:00:00Z",
            validitySeconds: 3600, delivery: "paper", simulation: true, payment: payment
        )
        let token = Claim.Receipt.Voucher(id: voucher, code: code, state: state)
        return Claim(job: job, receipt: Claim.Receipt(sale: record, voucher: token))
    }

    @MainActor
    private func render(_ claim: Claim, height: Int) throws -> CGImage {
        let image = try claim.printableImage()
        XCTAssertEqual(image.scale, 1)
        let raster = try XCTUnwrap(image.cgImage)
        XCTAssertEqual(raster.width, 384)
        XCTAssertEqual(raster.height, height)
        return raster
    }

    private func codes(_ image: CGImage) throws -> [String] {
        let detector = try XCTUnwrap(CIDetector(ofType: CIDetectorTypeQRCode,
            context: CIContext(options: [.useSoftwareRenderer: true]),
            options: [CIDetectorAccuracy: CIDetectorAccuracyHigh]))
        return try detector.features(in: CIImage(cgImage: image)).map {
            try XCTUnwrap(($0 as? CIQRCodeFeature)?.messageString)
        }
    }

    // Compare rendered pixels independently of backing-store offsets, compression and metadata.
    private func pixels(_ image: CGImage) throws -> Data {
        let count = image.width * image.height
        let context = try XCTUnwrap(CGContext(data: nil, width: image.width, height: image.height,
            bitsPerComponent: 8, bytesPerRow: image.width, space: CGColorSpaceCreateDeviceGray(),
            bitmapInfo: CGImageAlphaInfo.none.rawValue))
        context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        return Data(bytes: try XCTUnwrap(context.data), count: count)
    }

    @MainActor
    func testPaidReceiptAndDuplicateCopiesScanIndependently() throws {
        let original = try render(fixture(), height: 480)
        let reprint = try render(fixture(reprint: true), height: 480)
        let normal = try pixels(original)
        let duplicate = try pixels(reprint)
        XCTAssertNotEqual(normal, duplicate, "A duplicate must be visibly marked")
        let roll = try render(fixture(copies: 5), height: 2400)
        for copy in 0..<5 {
            let page = try XCTUnwrap(roll.cropping(to: CGRect(x: 0, y: copy * 480, width: 384, height: 480)))
            XCTAssertEqual(try codes(page), [expectedQR], "Unreadable or incorrect QR on copy \(copy + 1)")
            XCTAssertEqual(try pixels(page), copy == 0 ? normal : duplicate)
        }
    }

    @MainActor
    func testPrinterCheckHasInkAndNoVoucher() throws {
        let sheet = try render(fixture(test: true), height: 126)
        XCTAssertTrue(try pixels(sheet).contains { $0 < 128 }, "Blank test receipt")
        XCTAssertEqual(try codes(sheet), [])
        let withSale = Claim(job: fixture(test: true).job, receipt: fixture().receipt)
        assertInvalid(withSale)
    }

    @MainActor
    func testRejectsUnconfirmedPaymentInvalidVoucherAndUnprintableJobs() {
        assertInvalid(fixture(confirmed: ""))
        assertInvalid(fixture(evidence: "unrecorded"))
        assertInvalid(fixture(received: 99))
        assertInvalid(fixture(state: "redeemed"))
        assertInvalid(fixture(code: "TEST-VOID-0000-0000"))
        assertInvalid(fixture(mismatchedSite: true))
        assertInvalid(fixture(status: "queued"))
        assertInvalid(fixture(width: 80))
        assertInvalid(fixture(copies: 0))
        assertInvalid(fixture(copies: 6))
        assertInvalid(Claim(job: fixture().job, receipt: nil))
    }

    @MainActor
    private func assertInvalid(_ claim: Claim, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertThrowsError(try claim.printableImage(), file: file, line: line) { error in
            guard case PasoFiReceiptPrintError.invalidReceipt = error else {
                return XCTFail("Unexpected receipt error", file: file, line: line)
            }
        }
    }
}
