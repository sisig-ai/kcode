#pragma once

#include "KCodeMarkdownTextShadowNode.h"

#include <react/renderer/core/ConcreteComponentDescriptor.h>
#include <react/renderer/componentregistry/ComponentDescriptorProviderRegistry.h>

namespace facebook::react {
using KCodeMarkdownTextComponentDescriptor = ConcreteComponentDescriptor<KCodeMarkdownTextShadowNode>;

void KCodeMarkdownTextSpec_registerComponentDescriptorsFromCodegen(
  std::shared_ptr<const ComponentDescriptorProviderRegistry> registry);
}
