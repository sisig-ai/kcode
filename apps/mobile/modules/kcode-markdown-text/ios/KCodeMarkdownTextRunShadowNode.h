#pragma once

#include <react/renderer/components/KCodeMarkdownTextSpec/EventEmitters.h>
#include <react/renderer/components/KCodeMarkdownTextSpec/Props.h>
#include <react/renderer/components/KCodeMarkdownTextSpec/States.h>
#include <react/renderer/components/view/ConcreteViewShadowNode.h>

namespace facebook::react {
extern const char KCodeMarkdownTextRunComponentName[];

using KCodeMarkdownTextRunShadowNode = ConcreteViewShadowNode<
    KCodeMarkdownTextRunComponentName,
    KCodeMarkdownTextRunProps,
    KCodeMarkdownTextRunEventEmitter,
    KCodeMarkdownTextRunState>;
}
