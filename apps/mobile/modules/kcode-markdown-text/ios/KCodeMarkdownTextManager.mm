#import <React/RCTViewManager.h>
#import <React/RCTUIManager.h>
#import "RCTBridge.h"
#import "Utils.h"

@interface KCodeMarkdownTextManager : RCTViewManager
@end

@implementation KCodeMarkdownTextManager

RCT_EXPORT_MODULE(KCodeMarkdownText)

- (UIView *)view
{
  return [[UIView alloc] init];
}

RCT_CUSTOM_VIEW_PROPERTY(color, NSString, UIView)
{
}

@end

@interface KCodeMarkdownTextRunManager : RCTViewManager
@end

@implementation KCodeMarkdownTextRunManager

RCT_EXPORT_MODULE(KCodeMarkdownTextRun)

- (UIView *)view
{
  return nil;
}

@end
