#import "KCodeSourceTextRun.h"
#import <React/RCTFabricComponentsPlugins.h>
#import "KCodeSourceTextRunComponentDescriptor.h"
#import <react/renderer/components/KCodeSourceTextSpec/Props.h>
#import <react/renderer/components/KCodeSourceTextSpec/RCTComponentViewHelpers.h>

using namespace facebook::react;

@interface KCodeSourceTextRun () <RCTKCodeSourceTextRunViewProtocol>

@end

@implementation KCodeSourceTextRun {
  NSString *_text;
}

+ (ComponentDescriptorProvider)componentDescriptorProvider {
  return concreteComponentDescriptorProvider<
      KCodeSourceTextRunComponentDescriptor>();
}

- (instancetype)initWithFrame:(CGRect)frame {
  if (self = [super initWithFrame:frame]) {
    static const auto defaultProps =
        std::make_shared<const KCodeSourceTextRunProps>();
    _props = defaultProps;
  }
  return self;
}

- (void)updateProps:(Props::Shared const &)props
           oldProps:(Props::Shared const &)oldProps {
  const auto &oldViewProps =
      *std::static_pointer_cast<KCodeSourceTextRunProps const>(_props);
  const auto &newViewProps =
      *std::static_pointer_cast<KCodeSourceTextRunProps const>(props);

  if (newViewProps.text != oldViewProps.text) {
    NSString *text = [NSString stringWithUTF8String:newViewProps.text.c_str()];
    _text = text;
  }

  [super updateProps:props oldProps:oldProps];
}

+ (BOOL)shouldBeRecycled {
  return NO;
}

Class<RCTComponentViewProtocol> KCodeSourceTextRunCls(void) {
  return KCodeSourceTextRun.class;
}

@end
