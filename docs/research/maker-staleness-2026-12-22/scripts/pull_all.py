import datetime as dt, concurrent.futures as cf, sys
from pull_attempts import pull
s=dt.datetime(2026,12,8,tzinfo=dt.timezone.utc); e=dt.datetime(2026,12,21,19,tzinfo=dt.timezone.utc)
days=[]
while s<e: days.append((s,min(s+dt.timedelta(hours=12),e))); s+=dt.timedelta(hours=12)
def job(w):
    a,b=w; f=f"tape_{a:%m%d%H}.jsonl"
    open(f,'w').close()
    n=pull(a.strftime('%Y-%m-%dT%H:%M:%SZ'),b.strftime('%Y-%m-%dT%H:%M:%SZ'),f); return f,n
tot=0
with cf.ThreadPoolExecutor(2) as ex:
    for f,n in ex.map(job,days): tot+=n; print(f,n,tot,flush=True)
print("DONE",tot)
