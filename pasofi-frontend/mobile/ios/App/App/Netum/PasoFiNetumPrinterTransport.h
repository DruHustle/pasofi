#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>

NS_ASSUME_NONNULL_BEGIN

typedef NS_ENUM(NSInteger, PasoFiNetumPrinterState) {
    PasoFiNetumPrinterStateIdle,
    PasoFiNetumPrinterStateScanning,
    PasoFiNetumPrinterStateConnecting,
    PasoFiNetumPrinterStateConnected,
    PasoFiNetumPrinterStateDisconnecting,
};

typedef void (^PasoFiNetumDiscoveryHandler)(NSUUID *identifier, NSString *displayName);
typedef void (^PasoFiNetumStateHandler)(PasoFiNetumPrinterState state);

// Invoke on the main thread. The adapter retains no receipt contents or approval data across app restarts.
@interface PasoFiNetumPrinterTransport : NSObject

@property (nonatomic, readonly) PasoFiNetumPrinterState state;
@property (nonatomic, copy, nullable) PasoFiNetumStateHandler stateDidChange;

+ (instancetype)sharedTransport NS_SWIFT_NAME(sharedTransport());
+ (BOOL)isSDKAvailable NS_SWIFT_NAME(isSDKAvailable());
- (instancetype)init NS_UNAVAILABLE;
+ (instancetype)new NS_UNAVAILABLE;

// Starts discovery only after a visible action by the operator. Device names are for display.
- (BOOL)scanWithUserConsent:(BOOL)userConsent
                onDiscovery:(PasoFiNetumDiscoveryHandler)onDiscovery
                      error:(NSError * _Nullable * _Nullable)error
    NS_SWIFT_NAME(scan(withUserConsent:onDiscovery:));

- (void)stopScan;

// The operator confirms the NT-1809 or NT-1809DD label for the selected discovery result.
- (BOOL)connectSelectedPrinter:(NSUUID *)selectedIdentifier
                confirmedModel:(NSString *)confirmedModel
                   userConsent:(BOOL)userConsent
                         error:(NSError * _Nullable * _Nullable)error
    NS_SWIFT_NAME(connectSelectedPrinter(_:confirmedModel:userConsent:));

// Success means PasoFi invoked the SDK. The operator confirms the paper result.
- (BOOL)submitReceiptText:(NSString *)text
              userConsent:(BOOL)userConsent
                    error:(NSError * _Nullable * _Nullable)error
    NS_SWIFT_NAME(submitReceiptText(_:userConsent:));

- (BOOL)submitReceiptImage:(UIImage *)image
               userConsent:(BOOL)userConsent
                     error:(NSError * _Nullable * _Nullable)error
    NS_SWIFT_NAME(submitReceiptImage(_:userConsent:));

- (void)disconnect;

@end

NS_ASSUME_NONNULL_END
