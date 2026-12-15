#pragma once

#include "KCodeSourceTextShadowNode.h"

#include <react/renderer/componentregistry/ComponentDescriptorProviderRegistry.h>
#include <react/renderer/core/ConcreteComponentDescriptor.h>

namespace facebook::react {
using KCodeSourceTextComponentDescriptor =
    ConcreteComponentDescriptor<KCodeSourceTextShadowNode>;

void KCodeSourceTextSpec_registerComponentDescriptorsFromCodegen(
    std::shared_ptr<const ComponentDescriptorProviderRegistry> registry);
} // namespace facebook::react
