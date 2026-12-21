// 仅展示各入口准备好的信息。选择、授权和创建工单仍由原页面处理。
Component({
  properties: {
    mode: String,
    labels: Array,
    selected: Number,
    hints: Array,
    content: String,
    rows: Array,
  },
  methods: {
    cancel() { this.triggerEvent('cancel'); },
    choose(e) { this.triggerEvent('choose', { value: e.currentTarget.dataset.index }); },
    confirm() { this.triggerEvent('confirm'); },
    restore() { this.triggerEvent('restore'); },
    block() {},
  },
});
