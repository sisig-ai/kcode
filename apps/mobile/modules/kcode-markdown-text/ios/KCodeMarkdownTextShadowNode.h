#pragma once

#include <react/renderer/components/KCodeMarkdownTextSpec/EventEmitters.h>
#include <react/renderer/components/KCodeMarkdownTextSpec/Props.h>
#include <react/renderer/components/view/ConcreteViewShadowNode.h>
#include <react/renderer/textlayoutmanager/TextLayoutManager.h>
#include <react/renderer/core/LayoutContext.h>
#include <react/renderer/core/ShadowNode.h>

#include <string>
#include <vector>

namespace facebook::react {

extern const char KCodeMarkdownTextComponentName[];

struct KCodeMarkdownTextParagraphStyleRange {
  size_t location;
  size_t length;
  Float firstLineHeadIndent;
  Float headIndent;
  Float paragraphSpacing;
};

struct KCodeMarkdownTextAttachmentRange {
  size_t location;
  size_t length;
  std::string imageUri;
  /// Recolor the loaded image with the run's foreground color, like `sf:` symbols.
  bool tintWithForeground;
  Float chipWidth = 0;
  Float chipHeight = 0;
};

inline Float KCodeMarkdownTextAttachmentSize(const KCodeMarkdownTextAttachmentRange &) {
  return 14;
}

inline Float KCodeMarkdownTextAttachmentBaselineOffset(
    const KCodeMarkdownTextAttachmentRange &) {
  return -2;
}

class KCodeMarkdownTextStateReal final {
 public:
  AttributedString attributedString;
  std::vector<KCodeMarkdownTextParagraphStyleRange> paragraphStyleRanges;
  std::vector<KCodeMarkdownTextAttachmentRange> attachmentRanges;
};

class KCodeMarkdownTextShadowNode final : public ConcreteViewShadowNode<
KCodeMarkdownTextComponentName,
KCodeMarkdownTextProps,
KCodeMarkdownTextEventEmitter,
KCodeMarkdownTextStateReal> {
public:
  using ConcreteViewShadowNode::ConcreteViewShadowNode;

  KCodeMarkdownTextShadowNode(
   const ShadowNode& sourceShadowNode,
   const ShadowNodeFragment& fragment
  );

  static ShadowNodeTraits BaseTraits() {
    auto traits = ConcreteViewShadowNode::BaseTraits();
    traits.set(ShadowNodeTraits::Trait::LeafYogaNode);
    traits.set(ShadowNodeTraits::Trait::MeasurableYogaNode);
    return traits;
  }

  void layout(LayoutContext layoutContext) override;

  Size measureContent(
      const LayoutContext& layoutContext,
      const LayoutConstraints& layoutConstraints) const override;

private:
  mutable AttributedString _attributedString;
  mutable std::vector<KCodeMarkdownTextParagraphStyleRange> _paragraphStyleRanges;
  mutable std::vector<KCodeMarkdownTextAttachmentRange> _attachmentRanges;
};
} // namespace facebook::React
