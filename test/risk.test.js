import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scanRisk } from '../lib/risk.js'

test('V0.6 风险扫描：支付、删除、权限、会话都算高风险', () => {
  const kind = text => scanRisk([{ text }])?.kind
  assert.equal(kind('确认支付 ¥128'), '支付')
  assert.equal(kind('立即购买'), '支付')
  assert.equal(kind('删除全部数据'), '删除')
  assert.equal(kind('卸载应用'), '删除')
  assert.equal(kind('允许「相机」访问'), '权限')
  assert.equal(kind('退出登录'), '会话')
})

test('V0.6 风险扫描：普通界面与纯资源 id 不误伤', () => {
  assert.equal(scanRisk([{ text: '首页' }, { desc: '搜索' }]), null)
  assert.equal(scanRisk([]), null)
  // 资源 id 不参与判断：`btn_pay` 这种名字不能当成「到了支付页」。
  assert.equal(scanRisk([{ id: 'btn_pay' }]), null)
  // 命中时把控件文字带回去，报告里能说清停在哪。
  assert.equal(scanRisk([{ text: '确认订单并支付' }]).text, '确认订单并支付')
})
