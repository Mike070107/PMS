# Run from the repository root after building neighbor-web. Requires Playwright and Edge.
import json, time, base64, math
from playwright.sync_api import sync_playwright, expect
from pathlib import Path
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import urlsplit
build = Path('apps/neighbor-web/dist').resolve()
assert (build / 'index.html').exists()

class Handler(SimpleHTTPRequestHandler):

    def translate_path(self, path):
        q = (build / urlsplit(path).path.removeprefix('/beta/').strip('/')).resolve()
        assert q.is_relative_to(build)
        return str(q if q.is_file() else build / 'index.html')

    def log_message(self, *args):
        pass
server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
Thread(target=server.serve_forever, daemon=True).start()
access = {'isPlatformAdmin': False, 'isTenantAdmin': False, 'pages': {'patrol': {'view': True, 'edit': True, 'delete': False}, 'patrol-settings': {'view': True, 'edit': True, 'delete': False}}, 'scopeAll': True, 'communityIds': None, 'roleIds': [9]}
token = 'fixture.' + base64.urlsafe_b64encode(json.dumps({'exp': int(time.time()) + 3600}).encode()).decode().rstrip('=') + '.test'
with sync_playwright() as p:
    b = p.chromium.launch(channel='msedge', headless=True)
    for w, h in [(1440, 900), (375, 667), (320, 568)]:
        page = b.new_page(viewport={'width': w, 'height': h})
        page.set_default_timeout(25000)
        page.on('pageerror', lambda e: print('browser error', str(e), flush=True))
        groups = []
        tasks = []
        calls = []
        map_settings = dict(webKey="", configured=False, canEdit=True)

        def mock(route):
            path = route.request.url.split('/api/v1/')[-1].split('?')[0]
            calls.append(path)
            data = {}
            if path == 'auth/me':
                data = {'id': 1, 'role': 'staff', 'name': '巡检验收员', 'access': access}
            elif path == 'patrol/setup':
                data = {'communities': [{'id': 9, 'name': '隔离园区'}], 'employees': [{'id': 1, 'name': '甲'}, {'id': 2, 'name': '乙'}], 'groups': groups}
            elif path == 'patrol/map-settings':
                if route.request.method == 'POST':
                    body = route.request.post_data_json
                    assert body['securityCode'] == 'c'*32
                    map_settings.update(webKey=body['webKey'],configured=True)
                data = map_settings
            elif path == 'patrol/map-runtime':
                data = {'webKey':''}
            elif path == 'patrol/groups':
                d = route.request.post_data_json
                groups.append(dict(id=1, **d))
                data = {'saved': True}
                if w == 1440:
                    data['group'] = groups[-1]
                if w == 320:
                    route.abort('timedout')
                    return
            elif path == 'patrol/plans':
                plan = route.request.post_data_json
                vertices = plan['rule']['route']
                assert all((abs(p['lat'] - 31.04) < 0.04 and abs(p['lng'] - 121.45) < 0.05 for p in vertices))
                length_m = sum((111195 * math.hypot(b['lat'] - a['lat'], (b['lng'] - a['lng']) * math.cos(math.radians(a['lat']))) for a, b in zip(vertices, vertices[1:])))
                assert int(distance.replace(',', '').split()[0]) == round(length_m)
                plan['groupNames'] = ['联合巡检']
                tasks.append(dict(id=1, date=plan['date'], plan=plan, start=int(time.time() * 1000), end=int(time.time() * 1000) + 3600000, winner=None))
            elif path == 'patrol/tasks':
                if w == 320 and (not tasks):
                    route.fulfill(status=504, json={'message': '模拟班次任务超时'})
                    return
                data = tasks
            elif path == 'patrol/tasks/1/report':
                data = dict(task=tasks[0], plan=tasks[0]['plan'], runs=[])
            route.fulfill(json=data)
        page.route('**/api/**', mock)
        page.add_init_script('sessionStorage.setItem("pms.admin.token",' + json.dumps(token) + ');sessionStorage.setItem("pms.admin.user",JSON.stringify({id:1,role:"staff",name:"巡检验收员"}));')
        page.goto(f'http://127.0.0.1:{server.server_port}/beta/patrol', wait_until='commit', timeout=120000)
        page.locator('.patrolPage h1').wait_for(timeout=20000)
        area = page.locator('.patrolPage')
        area.get_by_text('班次任务读取失败' if w == 320 else '本小区暂无班次任务', exact=False).wait_for()
        assert area.get_by_text('上一页', exact=True).count() == 0
        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth')
        area.get_by_role('button', name='班组人员').click()
        area.get_by_label('班组名称').fill('联合巡检')
        area.get_by_label('甲', exact=True).check()
        area.get_by_label('乙', exact=True).check()
        before_setup = calls.count('patrol/setup')
        before_tasks = calls.count('patrol/tasks')
        area.get_by_role('button', name='保存班组').click()
        area.get_by_role('button', name='联合巡检').wait_for()
        assert calls.count('patrol/groups') == 1 and calls.count('patrol/tasks') == before_tasks
        assert calls.count('patrol/setup') == before_setup + (0 if w == 1440 else 1)
        area.get_by_role('button', name='新建计划').click()
        area.get_by_label('计划名称').fill('园区晚班')
        area.get_by_label('首次日期').fill('2026-12-08')
        area.get_by_label('联合巡检').check()
        svg = area.locator('svg[aria-label*="卫星地图"]')
        r = svg.bounding_box()
        assert area.locator('output').inner_text() == '0 米'
        svg.scroll_into_view_if_needed()
        svg.hover()
        tile = svg.locator('image').first
        before = tile.get_attribute('href')
        page.mouse.wheel(0, -120)
        expect(tile).not_to_have_attribute('href', before)
        assert area.locator('output').inner_text() == '0 米'
        for frac in [0.2, 0.4, 0.6]:
            svg.click(position={'x': r['width'] * frac, 'y': r['height'] * 0.5})

        def length():
            return int(area.locator('output').inner_text().replace(',', '').split()[0])
        original = length()
        assert original > 0
        area.get_by_role('button', name='撤销末点').click()
        assert 0 < length() < original
        svg.click(position={'x': r['width'] * 0.6, 'y': r['height'] * 0.5})
        distance = area.locator('output').inner_text()
        assert length() == original
        area.get_by_role('button', name='设为任务点').click()
        area.get_by_label('点位名称').fill('门岗')
        area.get_by_label('停留秒数').fill('60')
        area.get_by_label('必拍水印照片').check()
        area.get_by_role('button', name='发布巡检计划').click()
        area.get_by_role('button', name='查看报告').click()
        area.get_by_text('园区晚班 · 巡检报告').wait_for()
        assert 'patrol/tasks/1/report' in calls
        assert area.locator('output').inner_text() == distance
        page.goto(f'http://127.0.0.1:{server.server_port}/beta/patrol-settings')
        form = page.locator('.patrolPage')
        button = form.get_by_role('button',name='保存地图配置')
        button.click()
        expect(form.locator('[aria-invalid="true"]')).to_have_count(2)
        key_input = form.get_by_label('Web 端 Key',exact=False)
        secret_input = form.get_by_label('安全密钥',exact=False)
        key_input.fill('b'*32)
        secret_input.fill('c'*32)
        button.click()
        expect(form.get_by_role('status')).to_contain_text('配置已保存')
        expect(secret_input).to_have_value('')
        page.reload()
        expect(key_input).to_have_value('b'*32)
        expect(secret_input).to_have_value('')
        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth')
        print('PASS', w, h, flush=True)
        page.close()
    b.close()
server.shutdown()
