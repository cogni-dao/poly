import sys,os,datetime
from collections import defaultdict
sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
import replay2 as Q
d=defaultdict(lambda:[0,0.0,0.0,0.0,0.0,0.0,0])
for c,x,i,p,s,t in Q.fills(("actual",)):
    m=Q.mark(c,i,t+300);b60=Q.mark(c,i,t-60);b5=Q.mark(c,i,t-5);m60=Q.mark(c,i,t+60)
    if None in (m,b60,b5,m60): continue
    k=datetime.datetime.fromtimestamp(t,datetime.UTC).strftime("%m-%d");D=d[k]
    D[0]+=1;D[1]+=s;D[2]+=s*(m-p);D[3]+=s*(b60-p);D[4]+=s*(b5-p);D[5]+=s*(m60-p);D[6]+=1 if s<=5.01 else 0
print("day   fills shares  m60c/sh m5c/sh | tape mark minus our price, 60 s before / 5 s before the fill (c/sh)")
for k in sorted(d):
    D=d[k];print("%s %5d %6.0f  %+6.2f %+6.2f | %+6.2f %+6.2f"%(k,D[0],D[1],100*D[5]/D[1],100*D[2]/D[1],100*D[3]/D[1],100*D[4]/D[1]))
T=[sum(D[j] for D in d.values()) for j in range(7)]
print("ALL   %5d %6.0f  %+6.2f %+6.2f | %+6.2f %+6.2f"%(T[0],T[1],100*T[5]/T[1],100*T[2]/T[1],100*T[3]/T[1],100*T[4]/T[1]))
