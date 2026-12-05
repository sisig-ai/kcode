#pragma once

#include "KCodeMarkdownTextRunShadowNode.h"

#include <react/renderer/core/ConcreteComponentDescriptor.h>
#include <react/renderer/componentregistry/ComponentDescriptorProviderRegistry.h>

namespace facebook::react {
using KCodeMarkdownTextRunComponentDescriptor = ConcreteComponentDescriptor<KCodeMarkdownTextRunShadowNode>;

void KCodeMarkdownTextRunSpec_registerComponentDescriptorsFromCodegen(
  std::shared_ptr<const ComponentDescriptorProviderRegistry> registry);
}
