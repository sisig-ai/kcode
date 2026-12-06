#pragma once

#include <react/renderer/components/KCodeSourceTextSpec/EventEmitters.h>
#include <react/renderer/components/KCodeSourceTextSpec/Props.h>
#include <react/renderer/components/KCodeSourceTextSpec/States.h>
#include <react/renderer/components/view/ConcreteViewShadowNode.h>

namespace facebook::react {
extern const char KCodeSourceTextRunComponentName[];

using KCodeSourceTextRunShadowNode =
    ConcreteViewShadowNode<KCodeSourceTextRunComponentName, KCodeSourceTextRunProps,
                           KCodeSourceTextRunEventEmitter, KCodeSourceTextRunState>;
} // namespace facebook::react
