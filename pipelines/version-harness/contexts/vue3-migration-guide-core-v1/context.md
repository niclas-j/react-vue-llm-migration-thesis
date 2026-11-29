# Official Vue 2 to Vue 3 migration context

The following excerpts are an immutable reference from the official Vue migration guide. Apply only passages relevant to the supplied code and preserve its tested behavior and public API.

## [guide-lifecycle] Lifecycle option renames

Source: https://github.com/vuejs/v3-migration-guide/blob/0deb64017c39bcc50787b25596783b9825e956a4/src/breaking-changes/index.md

- The `destroyed` lifecycle option has been renamed to `unmounted`
- The `beforeDestroy` lifecycle option has been renamed to `beforeUnmount`

---

## [guide-global-api] Global API and application instance

Source: https://github.com/vuejs/v3-migration-guide/blob/0deb64017c39bcc50787b25596783b9825e956a4/src/breaking-changes/global-api.md

## A New Global API: `createApp`

Calling `createApp` returns an _app instance_, a new concept in Vue 3.

```js
import { createApp } from 'vue'

const app = createApp({})
```

If you're using a CDN build of Vue then `createApp` is exposed via the global `Vue` object:

```js
const { createApp } = Vue

const app = createApp({})
```

An app instance exposes a subset of the Vue 2 global APIs. The rule of thumb is _any APIs that globally mutate Vue's behavior are now moved to the app instance_. Here is a table of the Vue 2 global APIs and their corresponding instance APIs:

| 2.x Global API             | 3.x Instance API (`app`)                                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Vue.config                 | app.config                                                                                                                      |
| Vue.config.productionTip   | _removed_ ([see below](#config-productiontip-removed))                                                                          |
| Vue.config.ignoredElements | app.config.compilerOptions.isCustomElement ([see below](#config-ignoredelements-is-now-config-compileroptions-iscustomelement)) |
| Vue.component              | app.component                                                                                                                   |
| Vue.directive              | app.directive                                                                                                                   |
| Vue.mixin                  | app.mixin                                                                                                                       |
| Vue.use                    | app.use ([see below](#a-note-for-plugin-authors))                                                                               |
| Vue.prototype              | app.config.globalProperties ([see below](#vue-prototype-replaced-by-config-globalproperties))                                   |
| Vue.extend                 | _removed_ ([see below](#vue-extend-removed))                                                                                    |

All other global APIs that do not globally mutate behavior are now named exports, as documented in [Global API Treeshaking](./global-api-treeshaking.html).

### `Vue.prototype` Replaced by `config.globalProperties`

In Vue 2, `Vue.prototype` was commonly used to add properties that would be accessible in all components.

The equivalent in Vue 3 is [`config.globalProperties`](https://vuejs.org/api/application.html#app-config-globalproperties). These properties will be copied across as part of instantiating a component within the application:

```js
// before - Vue 2
Vue.prototype.$http = () => {}
```

```js
// after - Vue 3
const app = createApp({})
app.config.globalProperties.$http = () => {}
```

Using `provide` (discussed [below](#provide-inject)) should also be considered as an alternative to `globalProperties`.

[Migration build flag: `GLOBAL_PROTOTYPE`](../migration-build.html#compat-configuration)

### `Vue.extend` Removed

In Vue 2.x, `Vue.extend` was used to create a "subclass" of the base Vue constructor with the argument that should be an object containing component options. In Vue 3.x, we don't have the concept of component constructors anymore. Mounting a component should always use the `createApp` global API:

```js
// before - Vue 2

// create constructor
const Profile = Vue.extend({
  template: '<p>{{firstName}} {{lastName}} aka {{alias}}</p>',
  data() {
    return {
      firstName: 'Walter',
      lastName: 'White',
      alias: 'Heisenberg'
    }
  }
})
// create an instance of Profile and mount it on an element
new Profile().$mount('#mount-point')
```

```js
// after - Vue 3
const Profile = {
  template: '<p>{{firstName}} {{lastName}} aka {{alias}}</p>',
  data() {
    return {
      firstName: 'Walter',
      lastName: 'White',
      alias: 'Heisenberg'
    }
  }
}

Vue.createApp(Profile).mount('#mount-point')
```

#### Type Inference

In Vue 2, `Vue.extend` was also used for providing TypeScript type inference for the component options. In Vue 3, the `defineComponent` global API can be used in place of `Vue.extend` for the same purpose.

Note that although the return type of `defineComponent` is a constructor-like type, it is only used for TSX inference. At runtime `defineComponent` is largely a noop and will return the options object as-is.

#### Component Inheritance

In Vue 3, we strongly recommend favoring composition via [Composition API](https://vuejs.org/guide/reusability/composables.html) over inheritance and mixins. If for some reason you still need component inheritance, you can use the [`extends` option](https://vuejs.org/api/options-composition.html#extends) instead of `Vue.extend`.

[Migration build flag: `GLOBAL_EXTEND`](../migration-build.html#compat-configuration)

---

## [guide-global-api-treeshaking] Global API treeshaking

Source: https://github.com/vuejs/v3-migration-guide/blob/0deb64017c39bcc50787b25596783b9825e956a4/src/breaking-changes/global-api-treeshaking.md

## 3.x Syntax

In Vue 3, the global and internal APIs have been restructured with tree-shaking support in mind. As a result, the global APIs can now only be accessed as named exports for the ES Modules build. For example, our previous snippets should now look like this:

```js
import { nextTick } from 'vue'

nextTick(() => {
  // something DOM-related
})
```

and

```js
import { shallowMount } from '@vue/test-utils'
import { MyComponent } from './MyComponent.vue'
import { nextTick } from 'vue'

test('an async feature', async () => {
  const wrapper = shallowMount(MyComponent)

  // execute some DOM-related tasks

  await nextTick()

  // run your assertions
})
```

Calling `Vue.nextTick()` directly will now result in the infamous `undefined is not a function` error.

With this change, provided the module bundler supports tree-shaking, global APIs that are not used in a Vue application will be eliminated from the final bundle, resulting in an optimal file size.

## Affected APIs

These global APIs in Vue 2.x are affected by this change:

- `Vue.nextTick`
- `Vue.observable` (replaced by `Vue.reactive`)
- `Vue.version`
- `Vue.compile` (only in full builds)
- `Vue.set` (only in compat builds)
- `Vue.delete` (only in compat builds)

---

## [guide-v-model] Component v-model

Source: https://github.com/vuejs/v3-migration-guide/blob/0deb64017c39bcc50787b25596783b9825e956a4/src/breaking-changes/v-model.md

## Overview

In terms of what has changed, at a high level:

- **BREAKING:** When used on custom components, `v-model` prop and event default names are changed:
  - prop: `value` -> `modelValue`;
  - event: `input` -> `update:modelValue`;
- **BREAKING:** `v-bind`'s `.sync` modifier and component `model` option are removed and replaced with an argument on `v-model`;
- **NEW:** Multiple `v-model` bindings on the same component are possible now;
- **NEW:** Added the ability to create custom `v-model` modifiers.

For more information, read on!

## 2.x Syntax

In 2.x, using a `v-model` on a component was an equivalent of passing a `value` prop and emitting an `input` event:

```html
<ChildComponent v-model="pageTitle" />

<!-- would be shorthand for: -->

<ChildComponent :value="pageTitle" @input="pageTitle = $event" />
```

If we wanted to change prop or event names to something different, we would need to add a `model` option to `ChildComponent` component:

```html
<!-- ParentComponent.vue -->

<ChildComponent v-model="pageTitle" />
```

```js
// ChildComponent.vue

export default {
  model: {
    prop: 'title',
    event: 'change'
  },
  props: {
    // this allows using the `value` prop for a different purpose
    value: String,
    // use `title` as the prop which take the place of `value`
    title: {
      type: String,
      default: 'Default title'
    }
  }
}
```

So, `v-model` in this case would be a shorthand to

```html
<ChildComponent :title="pageTitle" @change="pageTitle = $event" />
```

### Using `v-bind.sync`

In some cases, we might need "two-way binding" for a prop (sometimes in addition to existing `v-model` for the different prop). To do so, we recommended emitting events in the pattern of `update:myPropName`. For example, for `ChildComponent` from the previous example with the `title` prop, we could communicate the intent of assigning a new value with:

```js
this.$emit('update:title', newValue)
```

Then the parent could listen to that event and update a local data property, if it wants to. For example:

```html
<ChildComponent :title="pageTitle" @update:title="pageTitle = $event" />
```

For convenience, we had a shorthand for this pattern with the `.sync` modifier:

```html
<ChildComponent :title.sync="pageTitle" />
```

## 3.x Syntax

In 3.x `v-model` on the custom component is an equivalent of passing a `modelValue` prop and emitting an `update:modelValue` event:

```html
<ChildComponent v-model="pageTitle" />

<!-- would be shorthand for: -->

<ChildComponent
  :modelValue="pageTitle"
  @update:modelValue="pageTitle = $event"
/>
```

### `v-model` arguments

To change a model name, instead of a `model` component option, now we can pass an _argument_ to `v-model`:

```html
<ChildComponent v-model:title="pageTitle" />

<!-- would be shorthand for: -->

<ChildComponent :title="pageTitle" @update:title="pageTitle = $event" />
```

![v-bind anatomy](/images/v-bind-instead-of-sync.png)

This also serves as a replacement to `.sync` modifier and allows us to have multiple `v-model`s on the custom component.

```html
<ChildComponent v-model:title="pageTitle" v-model:content="pageContent" />

<!-- would be shorthand for: -->

<ChildComponent
  :title="pageTitle"
  @update:title="pageTitle = $event"
  :content="pageContent"
  @update:content="pageContent = $event"
/>
```

### `v-model` modifiers

In addition to 2.x hard-coded `v-model` modifiers like `.trim`, now 3.x supports custom modifiers:

```html
<ChildComponent v-model.capitalize="pageTitle" />
```

Read more about [custom `v-model` modifiers on components](https://vuejs.org/guide/components/v-model.html#handling-v-model-modifiers).

## Migration Strategy

We recommend:

- checking your codebase for `.sync` usage and replace it with `v-model`:

  ```html
  <ChildComponent :title.sync="pageTitle" />

  <!-- to be replaced with -->

  <ChildComponent v-model:title="pageTitle" />
  ```

- for all `v-model`s without arguments, make sure to change props and events name to `modelValue` and `update:modelValue` respectively

  ```html
  <ChildComponent v-model="pageTitle" />
  ```

  ```js
  // ChildComponent.vue

  export default {
    props: {
      modelValue: String // previously was `value: String`
    },
    emits: ['update:modelValue'],
    methods: {
      changePageTitle(title) {
        this.$emit('update:modelValue', title) // previously was `this.$emit('input', title)`
      }
    }
  }
  ```

[Migration build flags:](../migration-build.html#compat-configuration)

- `COMPONENT_V_MODEL`
- `COMPILER_V_BIND_SYNC`

---

## [guide-emits] Emits option

Source: https://github.com/vuejs/v3-migration-guide/blob/0deb64017c39bcc50787b25596783b9825e956a4/src/breaking-changes/emits-option.md

## Overview

Vue 3 now offers an `emits` option, similar to the existing `props` option. This option can be used to define the events that a component can emit to its parent.

## 3.x Behavior

Similar to props, the events that the component emits can now be defined with the `emits` option:

```vue
<template>
  <div>
    <p>{{ text }}</p>
    <button v-on:click="$emit('accepted')">OK</button>
  </div>
</template>
<script>
  export default {
    props: ['text'],
    emits: ['accepted']
  }
</script>
```

The option also accepts an object, which allows the developer to define validators for the arguments that are passed with the emitted event, similar to validators in `props` definitions.

For more information on this, please read the [API documentation for this feature](https://vuejs.org/api/options-state.html#emits).

## Migration Strategy

It is highly recommended that you document all the events emitted by each of your components using `emits`.

This is especially important because of [the removal of the `.native` modifier](./v-on-native-modifier-removed.md). Any listeners for events that aren't declared with `emits` will now be included in the component's `$attrs`, which by default will be bound to the component's root node.

### Example

For components that re-emit native events to their parent, this would now lead to two events being fired:

```vue
<template>
  <button v-on:click="$emit('click', $event)">OK</button>
</template>
<script>
export default {
  emits: [] // without declared event
}
</script>
```

When a parent listens for the `click` event on the component:

```html
<my-button v-on:click="handleClick"></my-button>
```

it would now be triggered _twice_:

- Once from `$emit()`.
- Once from a native event listener applied to the root element.

Here you have two options:

1. Properly declare the `click` event. This is useful if you actually do add some logic to that event handler in `<my-button>`.
2. Remove the re-emitting of the event, since the parent can now listen for the native event easily, without adding `.native`. Suitable when you really only re-emit the event anyway.

---

## [guide-slots] Slots unification

Source: https://github.com/vuejs/v3-migration-guide/blob/0deb64017c39bcc50787b25596783b9825e956a4/src/breaking-changes/slots-unification.md

## Overview

This change unifies normal and scoped slots in 3.x.

Here is a quick summary of what has changed:

- `this.$slots` now exposes slots as functions
- **BREAKING**: `this.$scopedSlots` is removed

For more information, read on!

## 2.x Syntax

When using the render function, i.e., `h`, 2.x used to define the `slot` data property on the content nodes.

```js
// 2.x Syntax
h(LayoutComponent, [
  h('div', { slot: 'header' }, this.header),
  h('div', { slot: 'content' }, this.content)
])
```

In addition, when referencing scoped slots, they could be referenced using the following syntax:

```js
// 2.x Syntax
this.$scopedSlots.header
```

## 3.x Syntax

In 3.x, slots are defined as children of the current node as an object:

```js
// 3.x Syntax
h(LayoutComponent, {}, {
  header: () => h('div', this.header),
  content: () => h('div', this.content)
})
```

And when you need to reference scoped slots programmatically, they are now unified into the `$slots` option.

```js
// 2.x Syntax
this.$scopedSlots.header

// 3.x Syntax
this.$slots.header()
```

## Migration Strategy

A majority of the change has already been shipped in 2.6. As a result, the migration can happen in one step:

1. Replace all `this.$scopedSlots` occurrences with `this.$slots` in 3.x.
2. Replace all occurrences of `this.$slots.mySlot` with `this.$slots.mySlot()`

[Migration build flag: `INSTANCE_SCOPED_SLOTS`](../migration-build.html#compat-configuration)

---

## [guide-listeners] $listeners removal

Source: https://github.com/vuejs/v3-migration-guide/blob/0deb64017c39bcc50787b25596783b9825e956a4/src/breaking-changes/listeners-removed.md

## Overview

The `$listeners` object has been removed in Vue 3. Event listeners are now part of `$attrs`:

```js
{
  text: 'this is an attribute',
  onClose: () => console.log('close Event triggered')
}
```

## 2.x Syntax

In Vue 2, you can access attributes passed to your components with `this.$attrs`, and event listeners with `this.$listeners`.
In combination with `inheritAttrs: false`, they allow the developer to apply these attributes and listeners to some other element instead of the root element:

```html
<template>
  <label>
    <input type="text" v-bind="$attrs" v-on="$listeners" />
  </label>
</template>
<script>
  export default {
    inheritAttrs: false
  }
</script>
```

## 3.x Syntax

In Vue 3's virtual DOM, event listeners are now just attributes, prefixed with `on`, and as such are part of the `$attrs` object, so `$listeners` has been removed.

```vue
<template>
  <label>
    <input type="text" v-bind="$attrs" />
  </label>
</template>
<script>
export default {
  inheritAttrs: false
}
</script>
```

If this component received an `id` attribute and a `v-on:close` listener, the `$attrs` object will now look like this:

```js
{
  id: 'my-input',
  onClose: () => console.log('close Event triggered')
}
```

## Migration Strategy

Remove all usages of `$listeners`.

[Migration build flag: `INSTANCE_LISTENERS`](../migration-build.html#compat-configuration)

---

## [guide-attrs] $attrs class and style behavior

Source: https://github.com/vuejs/v3-migration-guide/blob/0deb64017c39bcc50787b25596783b9825e956a4/src/breaking-changes/attrs-includes-class-style.md

## Overview

`$attrs` now contains _all_ attributes passed to a component, including `class` and `style`.

## 2.x Behavior

`class` and `style` attributes get some special handling in the Vue 2 virtual DOM implementation. For that reason, they are _not_ included in `$attrs`, while all other attributes are.

A side effect of this manifests when using `inheritAttrs: false`:

- Attributes in `$attrs` are no longer automatically added to the root element, leaving it to the developer to decide where to add them.
- But `class` and `style`, not being part of `$attrs`, will still be applied to the component's root element:

```vue
<template>
  <label>
    <input type="text" v-bind="$attrs" />
  </label>
</template>
<script>
export default {
  inheritAttrs: false
}
</script>
```

when used like this:

```html
<my-component id="my-id" class="my-class"></my-component>
```

...will generate this HTML:

```html
<label class="my-class">
  <input type="text" id="my-id" />
</label>
```

## 3.x Behavior

`$attrs` contains _all_ attributes, which makes it easier to apply all of them to a different element. The example from above now generates the following HTML:

```html
<label>
  <input type="text" id="my-id" class="my-class" />
</label>
```

## Migration Strategy

In components that use `inheritAttrs: false`, make sure that styling still works as intended. If you previously relied on the special behavior of `class` and `style`, some visuals might be broken as these attributes might now be applied to another element.

[Migration build flag: `INSTANCE_ATTRS_CLASS_STYLE`](../migration-build.html#compat-configuration)

---

## [guide-render-function] Render function API

Source: https://github.com/vuejs/v3-migration-guide/blob/0deb64017c39bcc50787b25596783b9825e956a4/src/breaking-changes/render-function-api.md

## Overview

This change will not affect `<template>` users.

Here is a quick summary of what has changed:

- `h` is now globally imported instead of passed to render functions as an argument
- render function arguments changed to be more consistent between stateful and functional components
- VNodes now have a flat props structure

For more information, read on!

## Render Function Argument

### 2.x Syntax

In 2.x, the `render` function would automatically receive the `h` function (which is a conventional alias for `createElement`) as an argument:

```js
// Vue 2 Render Function Example
export default {
  render(h) {
    return h('div')
  }
}
```

### 3.x Syntax

In 3.x, `h` is now globally imported instead of being automatically passed as an argument.

```js
// Vue 3 Render Function Example
import { h } from 'vue'

export default {
  render() {
    return h('div')
  }
}
```

## VNode Props Format

### 2.x Syntax

In 2.x, `domProps` contained a nested list within the VNode props:

```js
// 2.x
{
  staticClass: 'button',
  class: {'is-outlined': isOutlined },
  staticStyle: { color: '#34495E' },
  style: { backgroundColor: buttonColor },
  attrs: { id: 'submit' },
  domProps: { innerHTML: '' },
  on: { click: submitForm },
  key: 'submit-button'
}
```

### 3.x Syntax

In 3.x, the entire VNode props structure is flattened. Using the example from above, here is what it would look like now.

```js
// 3.x Syntax
{
  class: ['button', { 'is-outlined': isOutlined }],
  style: [{ color: '#34495E' }, { backgroundColor: buttonColor }],
  id: 'submit',
  innerHTML: '',
  onClick: submitForm,
  key: 'submit-button'
}
```

## Registered Component

### 2.x Syntax

In 2.x, when a component has been registered, the render function would work well when passing the component's name as a string to the first argument:

```js
// 2.x
Vue.component('button-counter', {
  data() {
    return {
      count: 0
    }
  }
  template: `
    <button @click="count++">
      Clicked {{ count }} times.
    </button>
  `
})

export default {
  render(h) {
    return h('button-counter')
  }
}
```

### 3.x Syntax

In 3.x, with VNodes being context-free, we can no longer use a string ID to implicitly lookup registered components. Instead, we need to use an imported `resolveComponent` method:

```js
// 3.x
import { h, resolveComponent } from 'vue'

export default {
  setup() {
    const ButtonCounter = resolveComponent('button-counter')
    return () => h(ButtonCounter)
  }
}
```

For more information, see [The Render Function Api Change RFC](https://github.com/vuejs/rfcs/blob/master/active-rfcs/0008-render-function-api-change.md#context-free-vnodes).

---

## [guide-custom-directives] Custom directives

Source: https://github.com/vuejs/v3-migration-guide/blob/0deb64017c39bcc50787b25596783b9825e956a4/src/breaking-changes/custom-directives.md

## Overview

The hook functions for directives have been renamed to better align with the component lifecycle.

Additionally, the `expression` string is no longer passed as part of the `binding` object.

## 2.x Syntax

In Vue 2, custom directives were created by using the hooks listed below to target an element’s lifecycle, all of which are optional:

- **bind** - Called once the directive is bound to the element. Called only once.
- **inserted** - Called once the element is inserted into the parent DOM.
- **update** - This hook is called when the element updates, but children haven't been updated yet.
- **componentUpdated** - This hook is called once the component and the children have been updated.
- **unbind** - This hook is called once the directive is removed. Also called only once.

Here’s an example of this:

```html
<p v-highlight="'yellow'">Highlight this text bright yellow</p>
```

```js
Vue.directive('highlight', {
  bind(el, binding, vnode) {
    el.style.background = binding.value
  }
})
```

Here, in the initial setup for this element, the directive binds a style by passing in a value, that can be updated to different values through the application.

## 3.x Syntax

In Vue 3, however, we’ve created a more cohesive API for custom directives. As you can see, they differ greatly from our component lifecycle methods even though we’re hooking into similar events. We’ve now unified them like so:

- **created** - new! This is called before the element's attributes or event listeners are applied.
- bind → **beforeMount**
- inserted → **mounted**
- **beforeUpdate**: new! This is called before the element itself is updated, much like the component lifecycle hooks.
- update → removed! There were too many similarities to `updated`, so this is redundant. Please use `updated` instead.
- componentUpdated → **updated**
- **beforeUnmount**: new! Similar to component lifecycle hooks, this will be called right before an element is unmounted.
- unbind -> **unmounted**

The final API is as follows:

```js
const MyDirective = {
  created(el, binding, vnode, prevVnode) {}, // new
  beforeMount() {},
  mounted() {},
  beforeUpdate() {}, // new
  updated() {},
  beforeUnmount() {}, // new
  unmounted() {}
}
```

The resulting API could be used like this, mirroring the example from earlier:

```html
<p v-highlight="'yellow'">Highlight this text bright yellow</p>
```

```js
const app = Vue.createApp({})

app.directive('highlight', {
  beforeMount(el, binding, vnode) {
    el.style.background = binding.value
  }
})
```

Now that the custom directive lifecycle hooks mirror those of the components themselves, they become easier to reason about and remember!

### Edge Case: Accessing the component instance

It's generally recommended to keep directives independent of the component instance they are used in. Accessing the instance from within a custom directive is often a sign that the directive should rather be a component itself. However, there are situations where this actually makes sense.

In Vue 2, the component instance had to be accessed through the `vnode` argument:

```js
bind(el, binding, vnode) {
  const vm = vnode.context
}
```

In Vue 3, the instance is now part of the `binding`:

```js
mounted(el, binding, vnode) {
  const vm = binding.instance
}
```

:::warning
With [fragments](../new/fragments.html#overview) support, components can potentially have more than one root node. When applied to a multi-root component, a custom directive will be ignored and a warning will be logged.
:::
