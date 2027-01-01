// Read simple command positions without expanding variables or running the shell.
// Quoted pipes in filters and comments must never start a command.
const prefix=new Set(["if","elif","then","else","while","until","do","!","{","("]);
const controls=new Set(["for","in","case","esac","fi","done","break","continue","return","function","[[","[","}","]]","]"]);

export function shellCommands(script) {
  const result=[];
  let i=0;
  function scan(depth) {
    const documents=[];
    let arithmetic=0;
    let words=[],word="",quote="",quoted=false,pattern=false,condition=false;
    function flush(){
      if(word==="[[")condition=true;
      if(word==="]]")condition=false;
      if(word==="in" && words[0]==="case")pattern=true;
      // 引用・エスケープされた語はコマンド位置でも予約語として扱わない。
      if(word&&(quoted||words.length||!prefix.has(word)))words.push(word);
      quoted=false;
      word="";
    }
    function emit(){
      flush();
      while(/^[A-Za-z_]\w*=/.test(words[0]??""))words.shift();
      if(words[0]==="case")pattern=true;
      if(words[0]==="esac")pattern=false;
      if(words.length && !pattern && !controls.has(words[0]))result.push(words);
      words=[];
    }
    while(i<script.length){
      const ch=script[i++];
      if(ch==="\\"||ch==="'"||ch==='"')quoted=true;
      if(ch==="\\" && quote!=="'"){
        const next=script[i++];
        if(next && next!=="\n")word+=next;
      }else if(ch==="$" && script[i]==="(" && quote!=="'" && depth<12){
        i++;
        if(script[i]==="("){
          i++;
          arithmetic+=2;
          word+="$((...))";
        }else{
          word+="$()";
          scan(depth+1);
        }
      }else if(arithmetic){
        if(ch==="(")arithmetic++;
        if(ch===")")arithmetic--;
      }else if(quote){
        if(ch===quote)quote="";
        else word+=ch;
      }else if(ch==="'" || ch==='"')quote=ch;
      else if(ch==="<" && script[i]==="<" && script[i-2]!=="<"){
        const delimiter=/^<(-?)[ \t]*(["']?)([a-zA-Z_]\w*)\2(?=\s|$)/.exec(script.slice(i));
        if(delimiter){
          flush();
          documents.push({name:delimiter[3],stripTabs:!!delimiter[1]});
          i+=delimiter[0].length;
        }else word+=ch;
      }else if(ch==="#" && !word){
        while(i<script.length && script[i]!=="\n")i++;
      }else if(ch===")" && pattern){
        word="";words=[];pattern=false;
      }else if(ch===")" && depth){
        emit();return;
      }else if(ch===";" && script[i]===";"){
        emit();i++;pattern=true;
      }else if(ch==="\n" || ch===";" || ch==="|" || ch==="&"){
        if(condition)flush();
        else if(ch==="&" && script[i-2]===">")word+=ch;
        else emit();
        if(ch==="\n" && documents.length){
          // Here-document contents are data, not a sequence of shell commands.
          for(const {name,stripTabs} of documents){
            while(i<script.length){
              const end=script.indexOf("\n",i);
              const line=script.slice(i,end<0?script.length:end).replace(/\r$/,"");
              i=end<0?script.length:end+1;
              if((stripTabs?line.replace(/^\t+/,""):line)===name)break;
            }
          }
          documents.length=0;
        }
      }else if(/\s/.test(ch))flush();
      else word+=ch;
    }
    if(!quote)emit();
  }
  scan(0);
  return result;
}
