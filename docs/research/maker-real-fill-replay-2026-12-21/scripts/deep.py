# T20: T9's quote-distance rule at 5, 8 and 12 ticks.
import sys,os
sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
import replay2 as Q
Q.show("T0 actual",("actual",))
for k in (5,8,12):
    for strict in (False,True):
        rule=("dist",k,strict);pe,n,cost,sh=Q.score(rule)
        evf=sum(1 for e in pe["m5"] if e in Q.FIT);evt=sum(1 for e in pe["m5"] if e in Q.TEST)
        Q.show("T20 dist -%dc %s"%(k,"pessimistic" if strict else "optimistic"),rule)
        print("    events with a kept fill: FIT %d TEST %d"%(evf,evt))
