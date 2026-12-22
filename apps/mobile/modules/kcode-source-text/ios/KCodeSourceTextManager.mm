#import <React/RCTUIManager.h>
#import <React/RCTViewManager.h>

@interface KCodeSourceTextManager : RCTViewManager
@end

@implementation KCodeSourceTextManager

RCT_EXPORT_MODULE(KCodeSourceText)

- (UIView *)view {
  return [[UIView alloc] init];
}

@end

@interface KCodeSourceTextRunManager : RCTViewManager
@end

@implementation KCodeSourceTextRunManager

RCT_EXPORT_MODULE(KCodeSourceTextRun)

- (UIView *)view {
  return nil;
}

@end
