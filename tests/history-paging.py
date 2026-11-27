"""Mobile history UI against fictional data only, including a retry."""
from os import environ
from time import time
from urllib.parse import parse_qs,urlsplit
from playwright.sync_api import expect,sync_playwright

base=environ.get("SLV_URL","http://127.0.0.1:8774")
def fixture(n):
 return {"id":f"test-{n:03}","number":f"SAMPLE-{n:03}","type":"quotation",
         "customer":f"Fictional customer {n}","date":"2026-01-01","items":[{"description":"Test item","qty":1,"rate":1}],
         "savedAt":"2026-01-01T00:00:00.000Z"}
docs=[fixture(i) for i in range(539,-1,-1)]
offsets={doc["id"]:i+1 for i,doc in enumerate(docs)}
failed=False
def handle(route):
 global failed
 target=urlsplit(route.request.url)
 if target.netloc!=urlsplit(base).netloc:
  route.abort()
  return
 path=target.path
 if not path.startswith("/api/"):
  route.continue_()
  return
 if path=="/api/session":
  route.fulfill(json={"authenticated":True,"expiresAt":int(time()*1000)+300000})
 elif path=="/api/settings":
  route.fulfill(json={"business":{"name":"Fictional company"}})
 elif path=="/api/number":
  route.fulfill(json={"number":"UNSAVED-FIXTURE"})
 elif path=="/api/docs":
  assert route.request.method=="GET"
  assert route.request.headers.get("x-slv-documents-version")=="2"
  q=parse_qs(target.query)
  assert q.get("history")==["paged"]
  offset=offsets[q["beforeId"][0]] if "beforeId" in q else 0
  if offset==30 and not failed:
   failed=True;route.fulfill(status=503,json={"error":"Fixture temporary timeout"});return
  page=docs[offset:offset+30]
  if offset:
   assert q["beforeTime"]==[page[0]["savedAt"]]
  more={"savedAt":page[-1]["savedAt"],"id":page[-1]["id"]} if offset+30<len(docs) else None
  route.fulfill(json={"documents":page,"nextCursor":more})
 else:
  raise AssertionError(path)

with sync_playwright() as w:
 opts={"executable_path":environ.get("CHROMIUM_PATH"),"args":["--no-sandbox"]}
 if base.startswith("https:") and (proxy:=environ.get("https_proxy",environ.get("HTTPS_PROXY"))):
  p=urlsplit(proxy);opts["proxy"]={"server":p.scheme+"://"+p.netloc}
 b=w.chromium.launch(**opts)
 p=b.new_page(ignore_https_errors=True,is_mobile=True,has_touch=True,viewport={"width":390,"height":800})
 p.route("**/*",handle)
 errors=[]
 p.on("pageerror",lambda error:errors.append(str(error)))
 assert p.goto(base+"/",wait_until="domcontentloaded").ok
 rows=p.locator("#historyList [data-open]")
 older=p.get_by_role("button",name="Load older documents")
 expect(rows).to_have_count(30)
 older.tap()
 expect(p.locator("#historyStatus")).to_contain_text("Try again")
 expect(rows).to_have_count(30)
 for page in range(2,19):
  older.tap()
  expect(p.locator("#historyStatus")).to_contain_text(f"Page {page}")
  expect(rows).to_have_count(30)
 expect(older).to_be_hidden()
 expect(p.locator("#historyStatus")).to_contain_text("Page 18 · Oldest page")
 p.get_by_role("button",name="Newer documents").tap()
 expect(p.locator("#historyStatus")).to_have_text("Page 17")
 expect(p.locator('[data-open="test-030"]')).to_be_visible()
 older.tap()
 expect(p.locator("#historyStatus")).to_contain_text("Page 18")
 p.locator('[data-open="test-000"]').tap()
 expect(p.locator("#docNo")).to_have_value("SAMPLE-000")
 expect(p.locator("#customer")).to_have_value("Fictional customer 0")
 assert not errors,errors
 print("Mobile history: opened oldest of 540 across 18 pages; failed page retried without losing records.")
