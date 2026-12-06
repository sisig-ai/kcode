#pragma once

#include "HybridKCodeHighlightsSpec.hpp"

namespace margelo::nitro::kcodehighlights {

class HybridKCodeHighlights : public HybridKCodeHighlightsSpec {
public:
  HybridKCodeHighlights() : HybridObject(TAG) {}

  std::optional<std::shared_ptr<ArrayBuffer>> tokenize(SourceText source,
                                                       double language) override;
};

} // namespace margelo::nitro::kcodehighlights
