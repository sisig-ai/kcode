#pragma once

#include <KCodeHighlights/HybridKCodeHighlightsSpec.hpp>

namespace margelo::nitro::app::kcodehighlights {

class HybridKCodeHighlights : public HybridKCodeHighlightsSpec {
public:
  HybridKCodeHighlights() = default;

  std::optional<ArrayBuffer> tokenize(const std::string& source, double language) override;
};

} // namespace margelo::nitro::app::kcodehighlights
