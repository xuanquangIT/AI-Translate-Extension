// Optional macOS integration test. No Safari profile, persistent store or native messaging.
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

static WKWebExtensionController *controller;
static WKWebView *fixture, *options, *popup;
static id hostDelegate;
static BOOL localBuild, onlyLocalMT, interactiveBuild, realLocalPage;
static NSString *realModelId;
@class FixtureWindow;
static FixtureWindow *window;
@interface FixtureTab : NSObject <WKWebExtensionTab>
@end
@implementation FixtureTab
- (id<WKWebExtensionWindow>)windowForWebExtensionContext:(WKWebExtensionContext *)context { return (id)window; }
- (NSURL *)urlForWebExtensionContext:(WKWebExtensionContext *)context { return fixture.URL; }
- (WKWebView *)webViewForWebExtensionContext:(WKWebExtensionContext *)context { return fixture; }
@end
static FixtureTab *tab;
@interface FixtureWindow : NSObject <WKWebExtensionWindow>
@end
@implementation FixtureWindow
- (NSArray *)tabsForWebExtensionContext:(WKWebExtensionContext *)context { return @[tab]; }
- (id<WKWebExtensionTab>)activeTabForWebExtensionContext:(WKWebExtensionContext *)context { return tab; }
@end
@interface FixtureHost : NSObject <WKWebExtensionControllerDelegate>
@end
@implementation FixtureHost
- (NSArray *)webExtensionController:(WKWebExtensionController *)controller openWindowsForExtensionContext:(WKWebExtensionContext *)context {
    return window ? @[window] : @[];
}
@end

static void check(BOOL ok, const char *step) {
    printf("%s %s\n", ok ? "PASS" : "FAIL", step);
    if (!ok) exit(1);
}

static void reloadProfile(WKWebExtensionContext *context, NSURL *url) {
    options = nil;
    check([controller unloadExtensionContext:context error:NULL], "unload");
    check([controller loadExtensionContext:context error:NULL], "reload");
    [context loadBackgroundContentWithCompletionHandler:^(NSError *error) {
        check(!error && !context.errors.count, "worker restart");
        options = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 600, 500) configuration:context.webViewConfiguration];
        [options loadRequest:[NSURLRequest requestWithURL:url]];
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2*NSEC_PER_SEC), dispatch_get_main_queue(), ^{
            NSString *script = @"const r = await chrome.runtime.sendMessage({type:'GET_PROVIDERS'});"
                                "return r.providers?.[0]?.hasApiKey && r.providers[0].name === 'Edited';";
            [options callAsyncJavaScript:script arguments:@{} inFrame:nil inContentWorld:WKContentWorld.pageWorld
                       completionHandler:^(id result, NSError *error) {
                check(!error && [result boolValue], "profile after reload");
                exit(0);
            }];
        });
    }];
}

static void runJS(WKWebView *view, NSString *name, void (^done)(void)) {
    NSString *path = [@"scripts/safari/" stringByAppendingString:[name stringByAppendingString:@"-probe.txt"]];
    NSString *script = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:NULL];
    [view callAsyncJavaScript:script arguments:realLocalPage ? @{@"localModelId": realModelId} : @{} inFrame:nil inContentWorld:WKContentWorld.pageWorld
           completionHandler:^(id result, NSError *error) {
        if (!error && [result isKindOfClass:NSString.class]) printf("Unexpected probe result: %s\n", [result UTF8String]);
        check(!error && [result isEqual:@YES], name.UTF8String);
        done();
    }];
}

static void revokeProbe(WKWebExtensionContext *context, NSURL *optionsURL) {
    WKWebExtensionMatchPattern *site = [WKWebExtensionMatchPattern matchPatternWithString:@"http://127.0.0.1/*"];
    [context setPermissionStatus:WKWebExtensionContextPermissionStatusDeniedExplicitly forMatchPattern:site];
    runJS(popup, @"revoked", ^{
        [context setPermissionStatus:WKWebExtensionContextPermissionStatusGrantedExplicitly forMatchPattern:site];
        reloadProfile(context, optionsURL);
    });
}

static void runSequence(NSArray *steps, NSUInteger index, void (^done)(void)) {
    if (index == steps.count) {
        done();
        return;
    }
    NSArray *step = steps[index];
    runJS(step[0], step[1], ^{ runSequence(steps, index + 1, done); });
}

static void translationProbes(WKWebExtensionContext *context, NSURL *optionsURL) {
    popup = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 410, 600) configuration:context.webViewConfiguration];
    [popup loadRequest:[NSURLRequest requestWithURL:[context.baseURL URLByAppendingPathComponent:@"pages/popup/popup.html"]]];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        NSArray *steps = @[
            @[popup, @"popup"], @[popup, @"speech-settings"], @[fixture, @"speech-keys"], @[fixture, @"selection"], @[fixture, @"snapshot"], @[popup, @"popup-selection"],
            @[fixture, @"replace-restore"], @[popup, @"page-start"], @[fixture, @"page-dom"],
            @[popup, @"page-restore"], @[fixture, @"restored"], @[popup, @"page-start"], @[fixture, @"late-start"],
            @[popup, @"page-restore"], @[fixture, @"late-restore"]
        ];
        runSequence(steps, 0, ^{ revokeProbe(context, optionsURL); });
    });
}

static void pageProbes(WKWebExtensionContext *context, NSString *domProbe, void (^done)(void)) {
    popup = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 410, 600) configuration:context.webViewConfiguration];
    [popup loadRequest:[NSURLRequest requestWithURL:[context.baseURL URLByAppendingPathComponent:@"pages/popup/popup.html"]]];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        NSArray *steps = @[
            @[popup, @"page-start"], @[fixture, domProbe],
            @[popup, @"page-restore"], @[fixture, @"restored"]
        ];
        runSequence(steps, 0, done);
    });
}

static void probe(WKWebExtensionContext *context, WKWebsiteDataStore *store) {
    WKWebViewConfiguration *config = [WKWebViewConfiguration new];
    config.webExtensionController = controller;
    config.websiteDataStore = store;
    NSRect frame = NSMakeRect(0, 0, 600, 500);
    fixture = [[WKWebView alloc] initWithFrame:frame configuration:config];
    tab = [FixtureTab new];
    window = [FixtureWindow new];
    [controller didOpenWindow:window];
    [controller didOpenTab:tab];
    [fixture loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:localBuild ? @"http://127.0.0.1:8767/" : @"http://127.0.0.1:8765/"]]];
    options = [[WKWebView alloc] initWithFrame:frame configuration:context.webViewConfiguration];
    NSURL *url = [context.baseURL URLByAppendingPathComponent:@"pages/options/options.html"];
    [options loadRequest:[NSURLRequest requestWithURL:url]];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2*NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (realLocalPage) {
            runJS(options, @"real-local-options", ^{ pageProbes(context, @"real-page-dom", ^{ exit(0); }); });
            return;
        }
        if (interactiveBuild) {
            WKWebExtensionMatchPattern *loopback = [WKWebExtensionMatchPattern matchPatternWithString:@"http://127.0.0.1/*"];
            runJS(options, @"interactive-denied", ^{
                [context setPermissionStatus:WKWebExtensionContextPermissionStatusGrantedExplicitly forMatchPattern:loopback];
                runJS(options, @"interactive-granted", ^{
                    [fixture reload];
                    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), dispatch_get_main_queue(), ^{
                        [fixture evaluateJavaScript:@"document.body.dataset.isolated === 'yes'" completionHandler:^(id result, NSError *error) {
                            check(!error && [result boolValue], "dynamic content script injection");
                            runJS(fixture, @"selection", ^{
                                pageProbes(context, @"page-dom", ^{
                                    [context setPermissionStatus:WKWebExtensionContextPermissionStatusDeniedExplicitly forMatchPattern:loopback];
                                    runJS(options, @"interactive-denied", ^{ exit(0); });
                                });
                            });
                        }];
                    });
                });
            });
            return;
        }
        [fixture evaluateJavaScript:@"document.body.dataset.isolated === 'yes'" completionHandler:^(id result, NSError *error) {
            check(!error && [result boolValue], "content messaging and IndexedDB isolation");
            NSString *script = [NSString stringWithContentsOfFile:@"scripts/safari/options-probe.txt"
                                                        encoding:NSUTF8StringEncoding error:NULL];
            [options callAsyncJavaScript:script arguments:@{} inFrame:nil inContentWorld:WKContentWorld.pageWorld
                       completionHandler:^(id result, NSError *error) {
                check(!error && [result boolValue], "Options form, credential projection and mock translation");
                runJS(options, @"local-mt", ^{ translationProbes(context, url); });
            }];
        }];
    });
}

int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc < 2) return 1;
        NSString *mode = argc == 3 ? @(argv[2]) : @"";
        localBuild = [mode isEqualToString:@"local"];
        onlyLocalMT = [mode isEqualToString:@"mt-only"];
        interactiveBuild = [mode isEqualToString:@"interactive"];
        realLocalPage = [mode hasPrefix:@"real-local-page"];
        realModelId = [mode isEqualToString:@"real-local-page-index"] ? @"index-translate-2b-q8_0" : @"gemma-4-e2b-q4_k_m";
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
        NSURL *url = [NSURL fileURLWithPath:@(argv[1]) isDirectory:YES];
        [WKWebExtension extensionWithResourceBaseURL:url completionHandler:^(WKWebExtension *extension, NSError *error) {
            check(extension && !error && !extension.errors.count, "WebKit manifest");
            WKWebExtensionControllerConfiguration *config = [WKWebExtensionControllerConfiguration nonPersistentConfiguration];
            config.defaultWebsiteDataStore = [WKWebsiteDataStore nonPersistentDataStore];
            controller = [[WKWebExtensionController alloc] initWithConfiguration:config];
            hostDelegate = [FixtureHost new];
            controller.delegate = hostDelegate;
            WKWebExtensionContext *context = [WKWebExtensionContext contextForExtension:extension];
            context.hasAccessToPrivateData = YES; // Only this ephemeral controller's nonpersistent views.
            for (NSString *p in extension.requestedPermissions)
                [context setPermissionStatus:WKWebExtensionContextPermissionStatusGrantedExplicitly forPermission:p];
            WKWebExtensionMatchPattern *site = [WKWebExtensionMatchPattern matchPatternWithString:@"http://127.0.0.1/*"];
            if (!interactiveBuild)
                [context setPermissionStatus:WKWebExtensionContextPermissionStatusGrantedExplicitly forMatchPattern:site];
            check([controller loadExtensionContext:context error:NULL], "extension load");
            [context loadBackgroundContentWithCompletionHandler:^(NSError *error) {
                check(!error && !context.errors.count, "module worker");
                if (onlyLocalMT) {
                    NSRect frame = NSMakeRect(0, 0, 600, 500);
                    options = [[WKWebView alloc] initWithFrame:frame configuration:context.webViewConfiguration];
                    NSURL *url = [context.baseURL URLByAppendingPathComponent:@"pages/options/options.html"];
                    [options loadRequest:[NSURLRequest requestWithURL:url]];
                    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), dispatch_get_main_queue(), ^{
                        runJS(options, @"local-mt", ^{ exit(0); });
                    });
                } else {
                    probe(context, config.defaultWebsiteDataStore);
                }
            }];
        }];
        [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:realLocalPage ? 60 : 20]];
        check(NO, "smoke timeout");
    }
}
