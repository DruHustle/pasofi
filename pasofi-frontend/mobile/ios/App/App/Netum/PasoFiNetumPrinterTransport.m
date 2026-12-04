#import "PasoFiNetumPrinterTransport.h"
#import <TargetConditionals.h>
#import <dispatch/dispatch.h>

#if defined(PASOFI_NETUM_SDK_ENABLED) && PASOFI_NETUM_SDK_ENABLED == 1 && TARGET_OS_IOS && !TARGET_OS_SIMULATOR
#import <PrinterSDK.h>
#define PASOFI_HAS_NETUM_SDK 1
#else
#define PASOFI_HAS_NETUM_SDK 0
#endif

typedef NS_ENUM(NSInteger, PasoFiNetumError) {
    PasoFiNetumErrorUnavailable = 1,
    PasoFiNetumErrorConsent,
    PasoFiNetumErrorBusy,
    PasoFiNetumErrorDevice,
    PasoFiNetumErrorNotConnected,
    PasoFiNetumErrorReceipt,
};

static BOOL Reject(NSError **error, PasoFiNetumError code, NSString *message) {
    if (error != NULL) {
        *error = [NSError errorWithDomain:@"com.onesa.pasofi.netum-printer"
                                     code:code
                                 userInfo:@{NSLocalizedDescriptionKey: message}];
    }
    return NO;
}

@interface PasoFiNetumPrinterTransport ()
@property (nonatomic, readwrite) PasoFiNetumPrinterState state;
#if PASOFI_HAS_NETUM_SDK
@property (nonatomic, strong) PrinterSDK *vendor;
@property (nonatomic, strong) NSMutableDictionary<NSUUID *, Printer *> *discovered;
@property (nonatomic, strong, nullable) NSUUID *boundPrinterID;
@property (nonatomic, copy, nullable) PasoFiNetumDiscoveryHandler discoveryHandler;
@property (nonatomic) NSTimeInterval discoveryValidUntil;
@property (nonatomic) NSUInteger scanGeneration;
@property (nonatomic) NSUInteger connectionGeneration;
#endif
- (instancetype)initPrivate;
@end

@implementation PasoFiNetumPrinterTransport

+ (instancetype)sharedTransport {
    static PasoFiNetumPrinterTransport *transport;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        transport = [[PasoFiNetumPrinterTransport alloc] initPrivate];
    });
    return transport;
}

+ (BOOL)isSDKAvailable {
    return PASOFI_HAS_NETUM_SDK != 0;
}

- (instancetype)initPrivate {
    self = [super init];
#if PASOFI_HAS_NETUM_SDK
    if (self != nil) {
        _discovered = [NSMutableDictionary dictionary];
    }
#endif
    return self;
}

- (BOOL)requireUserAction:(BOOL)userConsent error:(NSError **)error {
    if (![PasoFiNetumPrinterTransport isSDKAvailable]) {
        return Reject(error, PasoFiNetumErrorUnavailable, @"NETUM printing is unavailable in this build.");
    }
    if (!userConsent || ![NSThread isMainThread] ||
        UIApplication.sharedApplication.applicationState != UIApplicationStateActive) {
        return Reject(error, PasoFiNetumErrorConsent, @"Select the printing action while PasoFi is open.");
    }
    return YES;
}

#if PASOFI_HAS_NETUM_SDK
- (BOOL)prepareVendor {
    if (self.vendor != nil) {
        return YES;
    }
    PrinterSDK *vendor = [PrinterSDK defaultPrinterSDK];
    if (vendor == nil) {
        return NO;
    }
    self.vendor = vendor;
    NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
    [center addObserver:self selector:@selector(vendorConnected:) name:PrinterConnectedNotification object:nil];
    [center addObserver:self selector:@selector(vendorDisconnected:) name:PrinterDisconnectedNotification object:nil];
    [center addObserver:self selector:@selector(backgrounded:) name:UIApplicationDidEnterBackgroundNotification object:nil];
    return YES;
}

- (void)updateState:(PasoFiNetumPrinterState)state {
    if (self.state == state) {
        return;
    }
    self.state = state;
    dispatch_async(dispatch_get_main_queue(), ^{
        PasoFiNetumStateHandler handler = self.stateDidChange;
        if (self.state == state && handler != nil) {
            handler(state);
        }
    });
}

- (BOOL)notificationMatchesPrinter:(NSNotification *)notification {
    if ([notification.object isKindOfClass:Printer.class]) {
        Printer *printer = notification.object;
        NSUUID *identifier = [[NSUUID alloc] initWithUUIDString:printer.UUIDString ?: @""];
        return [self.boundPrinterID isEqual:identifier];
    }
    // The SDK may give only the connection event. A new attempt waits for confirmed disconnection.
    return self.boundPrinterID != nil;
}

- (void)vendorConnected:(NSNotification *)notification {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (self.state == PasoFiNetumPrinterStateConnecting &&
            UIApplication.sharedApplication.applicationState == UIApplicationStateActive &&
            [self notificationMatchesPrinter:notification]) {
            [self updateState:PasoFiNetumPrinterStateConnected];
        }
    });
}

- (void)vendorDisconnected:(NSNotification *)notification {
    dispatch_async(dispatch_get_main_queue(), ^{
        if ((self.state == PasoFiNetumPrinterStateConnecting || self.state == PasoFiNetumPrinterStateConnected ||
             self.state == PasoFiNetumPrinterStateDisconnecting) &&
            [self notificationMatchesPrinter:notification]) {
            self.connectionGeneration += 1;
            self.boundPrinterID = nil;
            [self updateState:PasoFiNetumPrinterStateIdle];
        }
    });
}

- (void)backgrounded:(NSNotification *)notification {
    [self disconnect];
}
#endif

- (BOOL)scanWithUserConsent:(BOOL)userConsent
                onDiscovery:(PasoFiNetumDiscoveryHandler)onDiscovery
                      error:(NSError **)error {
    if (![self requireUserAction:userConsent error:error]) {
        return NO;
    }
#if PASOFI_HAS_NETUM_SDK
    if (self.state != PasoFiNetumPrinterStateIdle) {
        return Reject(error, PasoFiNetumErrorBusy, @"Disconnect the printer or finish the current scan first.");
    }
    if (![self prepareVendor]) {
        return Reject(error, PasoFiNetumErrorUnavailable, @"The NETUM SDK could not start.");
    }
    [self.discovered removeAllObjects];
    self.discoveryHandler = onDiscovery;
    self.discoveryValidUntil = NSProcessInfo.processInfo.systemUptime + 120.0;
    NSUInteger generation = ++self.scanGeneration;
    [self updateState:PasoFiNetumPrinterStateScanning];
    [self.vendor scanPrintersWithCompletion:^(Printer *printer) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (self.scanGeneration != generation || self.state != PasoFiNetumPrinterStateScanning ||
                UIApplication.sharedApplication.applicationState != UIApplicationStateActive) {
                return;
            }
            NSUUID *identifier = [[NSUUID alloc] initWithUUIDString:printer.UUIDString ?: @""];
            if (identifier == nil || self.discovered[identifier] != nil || self.discovered.count >= 32) {
                return;
            }
            self.discovered[identifier] = printer;
            NSString *name = [[printer.name componentsSeparatedByCharactersInSet:NSCharacterSet.controlCharacterSet]
                componentsJoinedByString:@" "];
            name = [name stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
            if (name.length > 80) {
                name = [name substringToIndex:80];
            }
            PasoFiNetumDiscoveryHandler handler = self.discoveryHandler;
            if (handler != nil) {
                handler(identifier, name.length == 0 ? @"Bluetooth printer" : name);
            }
        });
    }];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 15 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (self.scanGeneration == generation) {
            [self stopScan];
        }
    });
    return YES;
#else
    return NO;
#endif
}

- (void)stopScan {
#if PASOFI_HAS_NETUM_SDK
    if (![NSThread isMainThread] || self.state != PasoFiNetumPrinterStateScanning) {
        return;
    }
    self.scanGeneration += 1;
    self.discoveryHandler = nil;
    [self.vendor stopScanPrinters];
    [self updateState:PasoFiNetumPrinterStateIdle];
#endif
}

- (BOOL)connectSelectedPrinter:(NSUUID *)selectedIdentifier
                confirmedModel:(NSString *)confirmedModel
                   userConsent:(BOOL)userConsent
                         error:(NSError **)error {
    if (![self requireUserAction:userConsent error:error]) {
        return NO;
    }
#if PASOFI_HAS_NETUM_SDK
    if (self.state != PasoFiNetumPrinterStateIdle && self.state != PasoFiNetumPrinterStateScanning) {
        return Reject(error, PasoFiNetumErrorBusy, @"Disconnect the current printer first.");
    }
    BOOL supportedModel = [confirmedModel isEqualToString:@"NT-1809"] || [confirmedModel isEqualToString:@"NT-1809DD"];
    if (!supportedModel || selectedIdentifier == nil) {
        return Reject(error, PasoFiNetumErrorDevice, @"Select a printer and confirm its NT-1809 or NT-1809DD model label.");
    }
    Printer *printer = self.discovered[selectedIdentifier];
    if (printer == nil || self.discoveryValidUntil <= NSProcessInfo.processInfo.systemUptime) {
        return Reject(error, PasoFiNetumErrorDevice, @"Scan again to find the verified printer.");
    }
    [self stopScan];
    self.boundPrinterID = selectedIdentifier;
    NSUInteger generation = ++self.connectionGeneration;
    [self updateState:PasoFiNetumPrinterStateConnecting];
    [self.vendor connectBT:printer];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 15 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (self.connectionGeneration == generation && self.state == PasoFiNetumPrinterStateConnecting) {
            [self disconnect];
        }
    });
    return YES;
#else
    return NO;
#endif
}

- (BOOL)requireConnected:(BOOL)userConsent error:(NSError **)error {
    if (![self requireUserAction:userConsent error:error]) {
        return NO;
    }
    if (self.state != PasoFiNetumPrinterStateConnected) {
        return Reject(error, PasoFiNetumErrorNotConnected, @"Connect the verified NETUM printer before printing.");
    }
    return YES;
}

- (BOOL)submitReceiptText:(NSString *)text userConsent:(BOOL)userConsent error:(NSError **)error {
    if (![self requireConnected:userConsent error:error]) {
        return NO;
    }
#if PASOFI_HAS_NETUM_SDK
    NSMutableCharacterSet *controlCharacters = [NSCharacterSet.controlCharacterSet mutableCopy];
    [controlCharacters removeCharactersInString:@"\n\t"];
    NSUInteger length = [text lengthOfBytesUsingEncoding:NSUTF8StringEncoding];
    if (length == 0 || length > 4096 || [text rangeOfCharacterFromSet:controlCharacters].location != NSNotFound) {
        return Reject(error, PasoFiNetumErrorReceipt, @"Use plain receipt text up to 4 KB.");
    }
    [self.vendor printText:text];
    return YES;
#else
    return NO;
#endif
}

- (BOOL)submitReceiptImage:(UIImage *)image userConsent:(BOOL)userConsent error:(NSError **)error {
    if (![self requireConnected:userConsent error:error]) {
        return NO;
    }
#if PASOFI_HAS_NETUM_SDK
    CGImageRef raster = image.CGImage;
    if (raster == NULL || image.imageOrientation != UIImageOrientationUp ||
        CGImageGetWidth(raster) > 384 || CGImageGetHeight(raster) > 2400) {
        return Reject(error, PasoFiNetumErrorReceipt, @"Use an upright receipt image up to 384 by 2400 pixels.");
    }
    [self.vendor setPrintWidth:384];
    [self.vendor printImage:image];
    return YES;
#else
    return NO;
#endif
}

- (void)disconnect {
#if PASOFI_HAS_NETUM_SDK
    if (![NSThread isMainThread]) {
        return;
    }
    BOOL hasConnection = self.state == PasoFiNetumPrinterStateConnecting || self.state == PasoFiNetumPrinterStateConnected;
    [self stopScan];
    self.connectionGeneration += 1;
    [self.discovered removeAllObjects];
    if (hasConnection) {
        [self updateState:PasoFiNetumPrinterStateDisconnecting];
        [self.vendor disconnect];
    }
#endif
}

@end
